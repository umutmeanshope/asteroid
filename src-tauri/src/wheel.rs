//! High-resolution wheel scrolling on Wayland.
//!
//! GTK 3 binds version 5 of `wl_seat`, and compositors hold fractional wheel
//! events back from such clients until they add up to a whole notch, so
//! high-resolution wheels scroll in jumps. This binds a second, version 8
//! pointer on GTK's connection, which gets every fraction, and hands them to
//! the web view as smooth scroll events in place of GTK's own wheel events.
//! Touchpads are not held back and stay with GTK.

use std::cell::RefCell;
use std::sync::atomic::{AtomicBool, Ordering};

use gtk::gdk::{self, InputSource};
use gtk::glib::{self, Propagation, translate::{ToGlibPtr, ToGlibPtrMut}};
use gtk::prelude::*;
use wayland_client::backend::Backend;
use wayland_client::globals::{GlobalListContents, registry_queue_init};
use wayland_client::protocol::wl_pointer::{self, Axis, AxisSource, WlPointer};
use wayland_client::protocol::wl_registry::{self, WlRegistry};
use wayland_client::protocol::wl_seat::{self, Capability, WlSeat};
use wayland_client::{Connection, Dispatch, QueueHandle, WEnum};

/// Whether our pointer is receiving the wheel, so GTK's copy must be dropped.
static ACTIVE: AtomicBool = AtomicBool::new(false);

thread_local! {
    static WEBVIEW: RefCell<Option<gtk::Widget>> = const { RefCell::new(None) };
}

/// Must be called on the main thread. Does nothing outside Wayland, or when
/// the compositor has no high-resolution scrolling.
pub fn install(webview: gtk::Widget) {
    let display = webview.display();
    if !display.backend().is_wayland() {
        return;
    }
    let gdk_display: *mut gdk::ffi::GdkDisplay = display.to_glib_none().0;
    // SAFETY: the display is a Wayland one (checked above), and GTK keeps its
    // connection open until the process exits.
    let backend = unsafe {
        let wl_display = gdk_wayland_sys::gdk_wayland_display_get_wl_display(gdk_display.cast());
        Backend::from_foreign_display(wl_display.cast())
    };

    webview.connect_scroll_event(|_, event| {
        let from_wheel = event.source_device().is_some_and(|d| d.source() == InputSource::Mouse);
        if ACTIVE.load(Ordering::Relaxed) && from_wheel && !event.is_send_event() {
            Propagation::Stop
        } else {
            Propagation::Proceed
        }
    });
    WEBVIEW.set(Some(webview));

    let connection = Connection::from_backend(backend);
    std::thread::spawn(move || {
        let _ = listen(&connection);
        ACTIVE.store(false, Ordering::Relaxed);
    });
}

/// Reads our own event queue; returns only on error.
fn listen(connection: &Connection) -> Result<(), Box<dyn std::error::Error>> {
    let (globals, mut queue) = registry_queue_init::<Wheel>(connection)?;
    let _seat: WlSeat = globals.bind(&queue.handle(), 8..=8, ())?;
    let mut wheel = Wheel::default();
    loop {
        queue.blocking_dispatch(&mut wheel)?;
    }
}

#[derive(Default)]
struct Wheel {
    pointer: Option<WlPointer>,
    frame: Frame,
}

/// The scroll events of one `wl_pointer.frame`.
#[derive(Default)]
struct Frame {
    time: u32,
    x: f64,
    y: f64,
    source: Option<AxisSource>,
}

impl Frame {
    fn event(&mut self, event: wl_pointer::Event) {
        match event {
            wl_pointer::Event::Axis { time, axis, value } => {
                self.time = time;
                match axis {
                    WEnum::Value(Axis::HorizontalScroll) => self.x += value,
                    WEnum::Value(Axis::VerticalScroll) => self.y += value,
                    _ => {}
                }
            }
            wl_pointer::Event::AxisSource { axis_source } => self.source = axis_source.into_result().ok(),
            _ => {}
        }
    }

    /// Must match what `install` drops: GTK reports every source but these
    /// two as a mouse.
    fn is_wheel(&self) -> bool {
        (self.x != 0.0 || self.y != 0.0)
            && !matches!(self.source, Some(AxisSource::Finger | AxisSource::Continuous))
    }
}

impl Dispatch<WlPointer, ()> for Wheel {
    fn event(
        state: &mut Self,
        _: &WlPointer,
        event: wl_pointer::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        if !matches!(event, wl_pointer::Event::Frame) {
            return state.frame.event(event);
        }
        let frame = std::mem::take(&mut state.frame);
        if frame.is_wheel() {
            glib::MainContext::default().invoke(move || scroll(&frame));
        }
    }
}

impl Dispatch<WlSeat, ()> for Wheel {
    fn event(
        state: &mut Self,
        seat: &WlSeat,
        event: wl_seat::Event,
        _: &(),
        _: &Connection,
        handle: &QueueHandle<Self>,
    ) {
        let wl_seat::Event::Capabilities { capabilities: WEnum::Value(capabilities) } = event else {
            return;
        };
        if !capabilities.contains(Capability::Pointer) {
            if let Some(pointer) = state.pointer.take() {
                pointer.release();
            }
        } else if state.pointer.is_none() {
            state.pointer = Some(seat.get_pointer(handle, ()));
        }
        ACTIVE.store(state.pointer.is_some(), Ordering::Relaxed);
    }
}

impl Dispatch<WlRegistry, GlobalListContents> for Wheel {
    fn event(
        _: &mut Self,
        _: &WlRegistry,
        _: wl_registry::Event,
        _: &GlobalListContents,
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
    }
}

/// Sends a smooth scroll event to the web view if the pointer is over it.
fn scroll(frame: &Frame) {
    let Some(webview) = WEBVIEW.with_borrow(Clone::clone) else { return };
    let Some(window) = webview.window() else { return };
    let Some(pointer) = webview.display().default_seat().and_then(|s| s.pointer()) else { return };
    if pointer.window_at_position().0.as_ref() != Some(&window) {
        return;
    }
    let (_, x, y, modifiers) = window.device_position_double(&pointer);
    let (x_root, y_root) = window.root_coords(x as i32, y as i32);

    let mut event = gdk::Event::new(gdk::EventType::Scroll);
    event.set_device(Some(&pointer));
    event.set_source_device(Some(&pointer));
    event.set_screen(Some(&window.screen()));
    let raw: *mut gdk::ffi::GdkEvent = event.to_glib_none_mut().0;
    // SAFETY: the event was created as a scroll event, so `scroll` is the
    // live union field; the event owns (and releases) the window reference.
    unsafe {
        let scroll = &mut (*raw).scroll;
        scroll.window = window.to_glib_full();
        scroll.send_event = 1;
        scroll.time = frame.time;
        scroll.x = x;
        scroll.y = y;
        scroll.x_root = f64::from(x_root);
        scroll.y_root = f64::from(y_root);
        scroll.state = modifiers.bits();
        scroll.direction = gdk::ffi::GDK_SCROLL_SMOOTH;
        // The scale GTK itself uses, so a full notch scrolls as far as before.
        scroll.delta_x = frame.x / 10.0;
        scroll.delta_y = frame.y / 10.0;
    }
    gtk::main_do_event(&mut event);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(source: Option<AxisSource>, value: f64) -> Frame {
        let mut frame = Frame::default();
        if let Some(source) = source {
            frame.event(wl_pointer::Event::AxisSource { axis_source: WEnum::Value(source) });
        }
        frame.event(wl_pointer::Event::Axis { time: 1, axis: WEnum::Value(Axis::VerticalScroll), value });
        frame
    }

    #[test]
    fn takes_wheel_fractions_and_leaves_touchpads_to_gtk() {
        let wheel = frame(Some(AxisSource::Wheel), 0.375);
        assert!(wheel.is_wheel());
        assert_eq!((wheel.x, wheel.y), (0.0, 0.375));
        assert!(frame(None, 15.0).is_wheel());
        assert!(!frame(Some(AxisSource::Finger), 3.0).is_wheel());
        assert!(!frame(Some(AxisSource::Continuous), 3.0).is_wheel());
        assert!(!Frame::default().is_wheel());
    }
}
