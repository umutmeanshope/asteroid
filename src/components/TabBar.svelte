<script lang="ts">
  import { tick } from "svelte";
  import { flip } from "svelte/animate";
  import { app } from "../lib/state.svelte";
  import { displayName } from "../lib/util";
  import Icon from "./Icon.svelte";
  import type { IconName } from "./Icon.svelte";

  const icons: Record<string, IconName> = { note: "note", pdf: "pdf", image: "image", other: "file", folder: "folder" };

  // ---------- drag to reorder ----------
  // Pointer events rather than HTML drag and drop, which the window's file
  // drop handling can intercept. The dragged tab follows the pointer; the
  // others slide aside as it passes their middles. The order is saved on drop.
  let bar: HTMLDivElement | undefined = $state();
  let drag = $state<{ id: string; pointerId: number; startX: number; grab: number; x: number; offset: number; moved: boolean; original: string[] } | null>(null);
  let justDragged = false;
  const DRAG_THRESHOLD = 5;

  function tabEl(id: string) {
    return bar?.querySelector<HTMLElement>(`[data-tab="${id}"]`) ?? null;
  }

  /** Where a tab sits in the viewport, ignoring any drag offset. */
  function naturalLeft(el: HTMLElement) {
    return bar!.getBoundingClientRect().left + el.offsetLeft - bar!.scrollLeft;
  }

  function onPointerDown(e: PointerEvent, id: string) {
    if (e.button !== 0 || (e.target as HTMLElement).closest(".close")) return;
    const el = e.currentTarget as HTMLElement;
    drag = { id, pointerId: e.pointerId, startX: e.clientX, grab: e.clientX - naturalLeft(el), x: e.clientX, offset: 0, moved: false, original: app.tabs.map((t) => t.id) };
  }

  async function onPointerMove(e: PointerEvent) {
    if (!drag || e.pointerId !== drag.pointerId || !bar) return;
    drag.x = e.clientX;
    if (!drag.moved) {
      if (Math.abs(e.clientX - drag.startX) < DRAG_THRESHOLD) return;
      drag.moved = true;
      // Captured on the bar, which stays put while the tabs are re-ordered
      // (moving the captured element itself could drop the capture).
      try {
        bar.setPointerCapture(e.pointerId);
      } catch {
        // Not a live pointer (synthetic events); moves still reach the bar.
      }
      const tab = app.tabs.find((t) => t.id === drag!.id);
      if (tab) {
        app.activeId = tab.id;
        app.selected = tab.path;
      }
    }
    // Near either end of an overflowing bar, scroll it along.
    const box = bar.getBoundingClientRect();
    if (e.clientX < box.left + 28) bar.scrollLeft -= 10;
    else if (e.clientX > box.right - 28) bar.scrollLeft += 10;
    reorder();
    await tick();
    place();
  }

  /** Moves the dragged tab past any tab whose middle it has crossed. */
  function reorder() {
    if (!drag) return;
    const el = tabEl(drag.id);
    if (!el) return;
    const center = drag.x - drag.grab + el.offsetWidth / 2;
    const others = app.tabs.filter((t) => t.id !== drag!.id);
    let to = 0;
    for (const t of others) {
      const o = tabEl(t.id);
      if (o && naturalLeft(o) + o.offsetWidth / 2 < center) to++;
    }
    const from = app.tabs.findIndex((t) => t.id === drag!.id);
    if (from !== to) {
      const [tab] = app.tabs.splice(from, 1);
      app.tabs.splice(to, 0, tab);
    }
  }

  /** Puts the dragged tab under the pointer. */
  function place() {
    if (!drag) return;
    const el = tabEl(drag.id);
    if (el) drag.offset = drag.x - drag.grab - naturalLeft(el);
  }

  function endDrag(e: PointerEvent) {
    if (!drag || e.pointerId !== drag.pointerId) return;
    if (drag.moved) {
      // The click that follows a drag isn't a click on the tab.
      justDragged = true;
      setTimeout(() => (justDragged = false));
      app.saveWorkspace();
    }
    drag = null;
  }

  function cancelDrag() {
    if (!drag) return;
    if (drag.moved) {
      const order = drag.original;
      app.tabs.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
    }
    drag = null;
  }
</script>

<svelte:window onkeydown={(e) => e.key === "Escape" && drag?.moved && (e.preventDefault(), cancelDrag())} />

<div
  class="tabs"
  class:reordering={drag?.moved}
  data-tauri-drag-region
  bind:this={bar}
  role="tablist"
  tabindex="-1"
  onpointermove={onPointerMove}
  onpointerup={endDrag}
  onpointercancel={cancelDrag}
  onlostpointercapture={endDrag}
>
  {#each app.tabs as tab (tab.id)}
    {@const dragging = drag?.moved && drag.id === tab.id}
    <div
      class="tab"
      class:active={tab.id === app.activeId}
      class:dragging
      style:transform={dragging ? `translateX(${drag!.offset}px)` : undefined}
      data-tab={tab.id}
      animate:flip={{ duration: dragging ? 0 : 180 }}
      role="tab"
      tabindex="0"
      aria-selected={tab.id === app.activeId}
      title={drag?.moved ? undefined : tab.path}
      onpointerdown={(e) => onPointerDown(e, tab.id)}
      onclick={() => {
        if (justDragged) return;
        app.activeId = tab.id;
        app.selected = tab.path;
      }}
      onauxclick={(e) => e.button === 1 && app.closeTab(tab.id)}
      onkeydown={(e) => e.key === "Enter" && (app.activeId = tab.id)}
    >
      <span class="kind {tab.kind}"><Icon name={icons[tab.kind]} size={14} /></span>
      <span class="title">{displayName(tab.path)}</span>
      <button
        class="close"
        aria-label="Close tab"
        onclick={(e) => {
          e.stopPropagation();
          app.closeTab(tab.id);
        }}
      >
        <Icon name="xmark" size={11} stroke={2.2} />
      </button>
    </div>
  {/each}
  <button class="new" title="New note" onclick={() => app.newNote()}>
    <Icon name="plus" size={15} />
  </button>
</div>

<style>
  .tabs {
    position: relative;
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 4px;
    overflow-x: auto;
    scrollbar-width: none;
    padding: 4px 2px;
  }
  .tabs::-webkit-scrollbar {
    display: none;
  }
  .tab {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    max-width: 200px;
    height: 30px;
    padding: 0 6px 0 10px;
    border-radius: var(--r-pill);
    color: var(--label-2);
    font-size: 12.5px;
    font-weight: 500;
    flex: 0 1 auto;
    transition: background var(--dur) var(--ease), color var(--dur) var(--ease), box-shadow var(--dur);
  }
  .tab:hover {
    background: var(--fill-2);
    color: var(--label);
  }
  .tab.active {
    background: var(--elevated);
    color: var(--label);
    box-shadow: 0 0 0 0.5px var(--separator), 0 1px 3px rgba(0, 0, 0, 0.08), 0 4px 12px rgba(0, 0, 0, 0.05);
  }
  /* While dragging, the tab lifts and follows the pointer; the rest stay put
     except for the flip animation that slides them aside. */
  .tab.dragging {
    position: relative;
    z-index: 2;
    transition: none;
    box-shadow: 0 0 0 0.5px var(--separator), 0 4px 14px rgba(0, 0, 0, 0.16);
    cursor: grabbing;
  }
  .reordering .tab:not(.dragging) {
    pointer-events: none;
  }
  .reordering {
    cursor: grabbing;
  }
  .title {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .kind {
    color: var(--label-3);
  }
  .kind.pdf {
    color: var(--red);
  }
  .kind.image {
    color: var(--teal);
  }
  .tab.active .kind.note {
    color: var(--accent);
  }
  .close {
    display: grid;
    place-items: center;
    width: 18px;
    height: 18px;
    padding: 0;
    border: 0;
    border-radius: 50%;
    background: transparent;
    color: var(--label-3);
    opacity: 0;
    flex: none;
    transition: opacity var(--dur), background var(--dur);
  }
  .tab:hover .close,
  .tab.active .close {
    opacity: 1;
  }
  .close:hover {
    background: var(--fill);
    color: var(--label);
  }
  .new {
    display: grid;
    place-items: center;
    flex: none;
    width: 28px;
    height: 28px;
    border: 0;
    border-radius: 50%;
    background: transparent;
    color: var(--label-3);
  }
  .new:hover {
    background: var(--fill-2);
    color: var(--label);
  }
</style>
