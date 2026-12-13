<script lang="ts">
  import { flushSync, onMount, tick } from "svelte";
  import { api, message } from "../lib/api";
  import type { PDFDocumentProxy, RenderTask } from "../lib/pdf";
  import { openUrl } from "@tauri-apps/plugin-opener";
  import { flatten, loadOutline, resolveDest, type OutlineItem } from "../lib/pdfOutline";
  import { renderLinks, type LinkTarget } from "../lib/pdfLinks";
  import { findTarget, renderTarget, type RenderedTarget } from "../lib/pdfPreview";
  import { extractPageText, findInPage, type Layer, type Match, type PageText, paintHighlights } from "../lib/pdfSearch";
  import { app } from "../lib/state.svelte";
  import { debounce, isMac } from "../lib/util";
  import Icon from "./Icon.svelte";

  let { path, active = true }: { path: string; active?: boolean } = $props();

  interface PageSize {
    width: number;
    height: number;
  }

  let scroller: HTMLDivElement | undefined = $state();
  let doc = $state.raw<PDFDocumentProxy | null>(null);
  let sizes = $state<PageSize[]>([]);
  let scale = $state(1);
  let fit = $state(true);
  let current = $state(1);
  /** How far into the current page the reading line is, in CSS pixels. */
  let currentOffset = $state(0);
  let error = $state<string | null>(null);
  let pageInput = $state("1");

  // pdf.js is large; load it only when a PDF is opened.
  let pdfModule: typeof import("../lib/pdf") | undefined;

  /** Pages drawn (or being drawn) at a scale: `drawn` once the canvas is in
   *  place, `overlay` once their text and link layers are built. */
  type Rendered = { scale: number; task?: RenderTask; drawn?: boolean; overlay?: boolean };
  const rendered = new Map<number, Rendered>();

  // ---------- table of contents ----------
  /** null while loading; [] when the PDF has none. */
  let outline = $state.raw<OutlineItem[] | null>(null);
  let collapsed = $state<Record<string, boolean>>({});
  let outlineList: HTMLDivElement | undefined = $state();
  let allItems = $derived(outline ? flatten(outline) : []);
  let rows = $derived.by(() => {
    const out: { item: OutlineItem; depth: number }[] = [];
    const walk = (items: OutlineItem[], depth: number) => {
      for (const item of items) {
        out.push({ item, depth });
        if (item.children.length && !collapsed[item.id]) walk(item.children, depth + 1);
      }
    };
    walk(outline ?? [], 0);
    return out;
  });
  /** The section being read: the last entry that starts above the reading
   *  line (a third of the way down the view), using its position on the page. */
  let currentId = $derived.by(() => {
    let id: string | null = null;
    for (const { item } of allItems) {
      if (item.page === null || item.page > current) continue;
      const height = sizes[item.page - 1]?.height ?? 0;
      const startsAt = item.top === null ? 0 : (height - item.top) * scale;
      if (item.page < current || startsAt <= currentOffset) id = item.id;
    }
    return id ?? allItems.find(({ item }) => item.page !== null)?.item.id ?? null;
  });

  async function initOutline(pdf: PDFDocumentProxy) {
    const items = await loadOutline(pdf).catch(() => []);
    // Long outlines start with only the top level open.
    if (flatten(items).length > 40) {
      const closed: Record<string, boolean> = {};
      for (const item of items) if (item.children.length) closed[item.id] = true;
      collapsed = closed;
    }
    outline = items;
  }

  async function openItem(item: OutlineItem) {
    if (item.url) {
      void openUrl(item.url).catch(() => {});
      return;
    }
    if (item.page !== null) await scrollToDest(item.page, item.top);
  }

  /** Scrolls to a page and, if given, a position on it (PDF units from the bottom). */
  async function scrollToDest(page: number, top: number | null) {
    if (!doc || !scroller) return;
    const holder = scroller.querySelector<HTMLDivElement>(`[data-page="${page}"]`);
    if (!holder) return;
    let offset = 0;
    if (top !== null) {
      const viewport = (await doc.getPage(page)).getViewport({ scale });
      offset = Math.max(0, viewport.convertToViewportPoint(0, top)[1] - 12);
    }
    scroller.scrollTo({ top: holder.offsetTop + offset });
  }

  /** A link on a page was clicked. */
  async function followLink(target: LinkTarget) {
    if ("url" in target) {
      void openUrl(target.url).catch(() => {});
      return;
    }
    if (!doc) return;
    hidePreview(true);
    const { page, top } = await resolveDest(doc, target.dest as Parameters<typeof resolveDest>[1]);
    if (page !== null) await scrollToDest(page, top);
  }

  // ---------- link previews ----------
  // Hovering an internal link (a citation, figure, section) shows where it
  // goes: that column of the target page, scrollable, with the target marked.
  type Preview = (RenderedTarget & { page: number }) | null;
  let root: HTMLDivElement | undefined = $state();
  let preview = $state.raw<{ dest: unknown; content: NonNullable<Preview>; x: number; y: number; width: number; height: number; below: boolean } | null>(
    null,
  );
  let previewBox: HTMLDivElement | undefined = $state();
  const previews = new Map<string, Promise<Preview>>();
  let showTimer: ReturnType<typeof setTimeout> | undefined;
  let hideTimer: ReturnType<typeof setTimeout> | undefined;
  let hoverRun = 0;
  /** Preview width for a typical column; wide single-column pages may use the max. */
  const PREVIEW_WIDTH = 540;
  const MAX_PREVIEW_WIDTH = 760;
  const PREVIEW_HEIGHT = 360;
  /** Padding and scrollbar inside the preview. */
  const PREVIEW_CHROME = 32;

  function previewFor(dest: unknown): Promise<Preview> {
    const key = JSON.stringify(dest);
    let p = previews.get(key);
    if (!p) {
      p = (async () => {
        const { page, top, left } = await resolveDest(doc!, dest as Parameters<typeof resolveDest>[1]);
        if (page === null) return null;
        const target = await findTarget(doc!, page, top, left, typeof dest === "string" ? dest : undefined);
        return { ...(await renderTarget(doc!, target, PREVIEW_WIDTH - PREVIEW_CHROME)), page };
      })().catch(() => null);
      previews.set(key, p);
    }
    return p;
  }

  function hoverLink(target: { dest: unknown }, link: HTMLElement) {
    clearTimeout(hideTimer);
    clearTimeout(showTimer);
    if (preview && preview.dest === target.dest) return;
    const run = ++hoverRun;
    showTimer = setTimeout(async () => {
      const content = await previewFor(target.dest);
      if (run !== hoverRun || !content || !root) return;
      const box = root.getBoundingClientRect();
      const r = link.getBoundingClientRect();
      const width = Math.min(Math.max(PREVIEW_WIDTH, content.width + PREVIEW_CHROME), MAX_PREVIEW_WIDTH, box.width - 24);
      const roomBelow = box.bottom - r.bottom - 80; // leave the zoom bar clear
      const roomAbove = r.top - box.top - 16;
      const below = roomBelow >= PREVIEW_HEIGHT || roomBelow >= roomAbove;
      const height = Math.max(140, Math.min(PREVIEW_HEIGHT, below ? roomBelow : roomAbove));
      preview = {
        dest: target.dest,
        content,
        x: Math.max(12, Math.min(r.left - box.left - 24, box.width - width - 12)),
        y: below ? r.bottom - box.top + 6 : r.top - box.top - 6,
        width,
        height,
        below,
      };
    }, 280);
  }

  function hidePreview(now = false) {
    clearTimeout(showTimer);
    clearTimeout(hideTimer);
    hoverRun++;
    if (now) preview = null;
    else hideTimer = setTimeout(() => (preview = null), 220);
  }

  // Show the page and scroll it so the mark sits a third of the way down.
  $effect(() => {
    if (!previewBox || !preview) return;
    const { element, markTop, markLeft, markHeight } = preview.content;
    previewBox.replaceChildren(element);
    previewBox.scrollTop = Math.max(0, markTop - Math.max(16, (previewBox.clientHeight - markHeight) / 3));
    previewBox.scrollLeft = Math.max(0, markLeft - 12);
  });

  // Keep the current section visible in a long outline.
  $effect(() => {
    if (currentId === null || !app.pdfOutlineOpen) return;
    outlineList?.querySelector(`[data-id="${currentId}"]`)?.scrollIntoView({ block: "nearest" });
  });

  // ---------- find in PDF ----------
  let searchOpen = $state(false);
  let query = $state("");
  let matches = $state.raw<Match[]>([]);
  let selected = $state(-1);
  let searching = $state(false);
  /** Every page searched and none had any text: likely a scanned PDF. */
  let noText = $state(false);
  let searchInput: HTMLInputElement | undefined = $state();
  const pageTexts = new Map<number, PageText>();
  const layers = new Map<number, Layer>();
  let searchRun = 0;
  /** A match to scroll to once its page has rendered. */
  let pendingReveal = -1;

  async function pageText(n: number): Promise<PageText> {
    let text = pageTexts.get(n);
    if (!text) {
      text = await extractPageText(await doc!.getPage(n));
      pageTexts.set(n, text);
    }
    return text;
  }

  /** Repaints one rendered page's highlights for the current matches. */
  function paintPage(n: number) {
    const layer = layers.get(n);
    const text = pageTexts.get(n);
    if (!layer || !text) return;
    const onPage = matches.filter((m) => m.page === n);
    const current = matches[selected];
    paintHighlights(layer, text, onPage, current?.page === n ? onPage.indexOf(current) : -1);
  }

  function paintAll() {
    for (const n of layers.keys()) paintPage(n);
  }

  async function runSearch(q: string) {
    const run = ++searchRun;
    matches = [];
    selected = -1;
    noText = false;
    paintAll();
    if (!doc || !q.trim()) {
      searching = false;
      return;
    }
    searching = true;
    let anyText = false;
    // Pages in order, so matches stay sorted; the first match at or after the
    // page being read is selected as soon as it turns up.
    for (let n = 1; n <= doc.numPages; n++) {
      const text = await pageText(n);
      if (run !== searchRun) return;
      anyText ||= text.text.trim().length > 0;
      const found = findInPage(text, q, n);
      if (found.length) {
        matches = [...matches, ...found];
        if (selected === -1 && n >= current) reveal(matches.length - found.length);
        else paintPage(n);
      }
    }
    searching = false;
    noText = !anyText;
    if (selected === -1 && matches.length) reveal(0);
  }

  const searchSoon = debounce((q: string) => void runSearch(q), 180);

  /** Selects match `i`, highlights it and scrolls it into view. */
  function reveal(i: number) {
    const previous = matches[selected];
    selected = i;
    const match = matches[i];
    if (previous && previous.page !== match?.page) paintPage(previous.page);
    if (!match) return;
    paintPage(match.page);
    if (layers.has(match.page)) scrollToSelected();
    else {
      pendingReveal = i;
      goTo(match.page);
    }
  }

  function scrollToSelected() {
    scroller?.querySelector(".textLayer .highlight.selected")?.scrollIntoView({ block: "center", inline: "nearest" });
  }

  function step(dir: 1 | -1) {
    if (!matches.length) return;
    reveal((selected + dir + matches.length) % matches.length);
  }

  async function openSearch() {
    searchOpen = true;
    await tick();
    searchInput?.focus();
    searchInput?.select();
  }

  function closeSearch() {
    searchOpen = false;
    searchRun++;
    searching = false;
    matches = [];
    selected = -1;
    paintAll();
  }

  function onKeydown(e: KeyboardEvent) {
    if (!active || !doc) return;
    const mod = isMac ? e.metaKey : e.ctrlKey;
    const key = e.key.toLowerCase();
    if (mod && key === "f" && !e.shiftKey) {
      e.preventDefault();
      void openSearch();
    } else if (mod && key === "g" && searchOpen) {
      e.preventDefault();
      step(e.shiftKey ? -1 : 1);
    } else if (key === "escape" && searchOpen) {
      e.preventDefault();
      closeSearch();
    }
  }
  let observer: IntersectionObserver | undefined;
  let keeper: IntersectionObserver | undefined;
  const visible = new Set<number>();

  // ---------- scrolling ----------
  // Smooth scrolling needs the main thread free while the view moves. So the
  // pages are drawn as they come near, but their text and link layers (many
  // positioned elements each) are built once scrolling pauses, and pages far
  // away are let go so their canvases don't pile up.
  let scrolling = false;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  let scrollFrame = 0;
  const overlayQueue = new Set<number>();
  let overlayBusy = false;

  function fitScale() {
    if (!scroller || !sizes.length) return 1;
    const widest = Math.max(...sizes.map((s) => s.width));
    return Math.max(0.25, Math.min(4, (scroller.clientWidth - 64) / widest));
  }

  async function renderPage(n: number) {
    if (!doc || !scroller || zooming) return; // drawn once zooming stops
    const holder = scroller.querySelector<HTMLDivElement>(`[data-page="${n}"]`);
    if (!holder) return;
    const done = rendered.get(n);
    if (done && done.scale === scale) {
      // Drawn earlier but its layers were skipped (it went out of view before
      // scrolling stopped, as in a long flick): build them now.
      if (done.drawn && !done.overlay) queueOverlay(n);
      return;
    }
    done?.task?.cancel();
    // The old drawing stays, stretched, until the new one is in; the layers
    // don't stretch.
    holder.querySelectorAll(".textLayer, .linkLayer").forEach((el) => el.remove());
    layers.delete(n);

    const target = scale;
    const entry: Rendered = { scale: target };
    rendered.set(n, entry);
    try {
      const page = await doc.getPage(n);
      const viewport = page.getViewport({ scale: target });
      const ratio = window.devicePixelRatio || 1;
      const canvas = document.createElement("canvas");
      canvas.width = Math.floor(viewport.width * ratio);
      canvas.height = Math.floor(viewport.height * ratio);
      const task = page.render({
        canvas,
        viewport,
        transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : undefined,
      });
      entry.task = task;
      await task.promise;
      if (rendered.get(n) !== entry) return;

      holder.replaceChildren(canvas);
      entry.drawn = true;
      queueOverlay(n);
    } catch (e) {
      if ((e as { name?: string })?.name === "RenderingCancelledException") return;
      rendered.delete(n);
      // Say so on the page rather than leaving it blank.
      console.error(`PDF page ${n} failed to render (pdf.js ${pdfModule?.pdfjsBuild} build):`, e);
      const note = document.createElement("div");
      note.className = "page-error";
      note.textContent = `This page couldn’t be drawn: ${message(e)}`;
      holder.replaceChildren(note);
    }
  }

  function queueOverlay(n: number) {
    overlayQueue.add(n);
    if (!scrolling) void buildOverlays();
  }

  /** Builds queued text and link layers, one page at a time, nearest first,
   *  stopping as soon as scrolling starts again. */
  async function buildOverlays() {
    if (overlayBusy) return;
    overlayBusy = true;
    try {
      while (overlayQueue.size && !scrolling) {
        const n = [...overlayQueue].sort((a, b) => Math.abs(a - current) - Math.abs(b - current))[0];
        overlayQueue.delete(n);
        await buildOverlay(n);
        await new Promise((r) => setTimeout(r)); // let a frame through
      }
    } finally {
      overlayBusy = false;
    }
  }

  async function buildOverlay(n: number) {
    const entry = rendered.get(n);
    const holder = scroller?.querySelector<HTMLDivElement>(`[data-page="${n}"]`);
    // Pages out of view wait; renderPage queues them again when they're back.
    if (!doc || zooming || !entry || entry.overlay || !entry.drawn || !holder || !visible.has(n)) return;
    entry.overlay = true;
    const target = entry.scale;
    const page = await doc.getPage(n);
    const viewport = page.getViewport({ scale: target });
    const textLayer = document.createElement("div");
    textLayer.className = "textLayer";
    const linkLayer = document.createElement("div");
    linkLayer.className = "linkLayer";
    holder.style.setProperty("--scale-factor", String(target));
    holder.style.setProperty("--total-scale-factor", String(target));
    holder.style.setProperty("--user-unit", "1");
    const layer = new pdfModule!.pdfjs.TextLayer({ textContentSource: page.streamTextContent(), container: textLayer, viewport });
    // Built off-document, then added in one go.
    await Promise.all([
      layer.render(),
      renderLinks(page, viewport, linkLayer, { open: followLink, hover: hoverLink, leave: () => hidePreview() }).catch(() => {}),
    ]);
    if (rendered.get(n) !== entry) return;
    holder.append(textLayer, linkLayer);
    layers.set(n, { divs: layer.textDivs, strs: layer.textContentItemsStr });
    if (matches.some((m) => m.page === n)) {
      await pageText(n);
      paintPage(n);
      if (pendingReveal >= 0 && matches[pendingReveal]?.page === n) {
        pendingReveal = -1;
        scrollToSelected();
      }
    }
  }

  /** Lets go of a page that's far out of view. */
  function release(n: number) {
    const entry = rendered.get(n);
    if (!entry) return;
    entry.task?.cancel();
    rendered.delete(n);
    layers.delete(n);
    overlayQueue.delete(n);
    scroller?.querySelector<HTMLDivElement>(`[data-page="${n}"]`)?.replaceChildren();
  }

  function relayout() {
    for (const n of visible) void renderPage(n);
  }

  // ---------- zooming ----------
  // While zooming, pages are only stretched, keeping the point under the
  // pointer still; they are redrawn sharp once it stops.
  let zooming = $state(false);
  let zoomTimer: ReturnType<typeof setTimeout> | undefined;
  let zoomFrame = 0;
  let zoomTime = 0;
  let zoomTarget = 1;
  let pointer = { x: 0, y: 0 };
  /** The spot held still: a fraction of a page, and where it is on screen.
   *  Kept for the whole zoom, so rounding doesn't add up to a drift. */
  let anchor: { page: Element; fx: number; fy: number; x: number; y: number } | undefined;
  let ctrlDown = false;

  const clampScale = (s: number) => Math.max(0.25, Math.min(5, s));

  function anchorAt(x: number, y: number) {
    if (anchor?.x === x && anchor.y === y) return anchor;
    const page =
      document.elementFromPoint(x, y)?.closest(".page") ?? scroller?.querySelector(`[data-page="${current}"]`);
    if (!page) return undefined;
    const box = page.getBoundingClientRect();
    return { page, fx: (x - box.left) / box.width, fy: (y - box.top) / box.height, x, y };
  }

  function applyScale(next: number, x: number, y: number) {
    if (!scroller || next === scale) return;
    if (preview) hidePreview(true);
    anchor = anchorAt(x, y);
    zooming = true;
    scale = next;
    flushSync();
    if (anchor) {
      const box = anchor.page.getBoundingClientRect();
      scroller.scrollLeft += box.left + anchor.fx * box.width - x;
      scroller.scrollTop += box.top + anchor.fy * box.height - y;
    }
    clearTimeout(zoomTimer);
    zoomTimer = setTimeout(() => {
      zooming = false;
      anchor = undefined;
      relayout();
    }, 150);
  }

  /** Goes straight to a scale, around the middle of the view. */
  function setScale(next: number, keepFit = false) {
    if (!scroller) return;
    cancelAnimationFrame(zoomFrame);
    zoomFrame = 0;
    fit = keepFit;
    const box = scroller.getBoundingClientRect();
    applyScale(clampScale(next), box.left + scroller.clientWidth / 2, box.top + scroller.clientHeight / 2);
  }

  /** Eases towards the scale asked for so far, so coarse wheel notches glide. */
  function zoomStep(now: number) {
    const left = zoomTarget / scale;
    const done = Math.abs(Math.log(left)) < 0.002;
    const part = 1 - Math.exp(-Math.min(32, Math.max(0, now - zoomTime)) / 40);
    zoomTime = now;
    applyScale(done ? zoomTarget : scale * left ** part, pointer.x, pointer.y);
    zoomFrame = done ? 0 : requestAnimationFrame(zoomStep);
  }

  function onScroll() {
    if (preview) hidePreview(true);
    scrolling = true;
    clearTimeout(settleTimer);
    settleTimer = setTimeout(() => {
      scrolling = false;
      void buildOverlays();
    }, 150);
    // The page counter and outline follow once per frame, not per event.
    if (!scrollFrame) {
      scrollFrame = requestAnimationFrame(() => {
        scrollFrame = 0;
        trackPage();
      });
    }
  }

  function trackPage() {
    if (!scroller) return;
    const mid = scroller.scrollTop + scroller.clientHeight / 3;
    let y = 16;
    for (let i = 0; i < sizes.length; i++) {
      const top = y;
      y += sizes[i].height * scale + 16;
      if (y > mid) {
        current = i + 1;
        currentOffset = mid - top;
        pageInput = String(current);
        return;
      }
    }
  }

  function goTo(n: number) {
    const target = scroller?.querySelector<HTMLDivElement>(`[data-page="${n}"]`);
    target?.scrollIntoView({ block: "start" });
  }

  // Ctrl/⌘+wheel zooms the PDF. Touchpad pinches arrive as Ctrl+wheel too,
  // with no key held, and would zoom the whole window if not cancelled here,
  // so this listener stays on. It returns at once for plain scrolling, and the
  // heavy work is kept off the main thread while scrolling, so scrolling
  // rarely waits on it.
  function onWheel(e: WheelEvent) {
    if (!e.ctrlKey && !e.metaKey) {
      anchor = undefined;
      return;
    }
    e.preventDefault();
    // With the key held this is scrolling: about 10% per wheel notch (100 to
    // 130px), less for smaller steps. Without it, a pinch, whose deltas are
    // hundredths of a zoom; capped at 10% an event.
    const by = e.metaKey || ctrlDown ? -e.deltaY * 0.0008 : Math.max(-10, Math.min(10, -e.deltaY)) / 100;
    if (!by) return;
    zoomTarget = clampScale((zoomFrame ? zoomTarget : scale) * Math.exp(by));
    pointer = { x: e.clientX, y: e.clientY };
    fit = false;
    if (!zoomFrame) {
      zoomTime = performance.now();
      zoomFrame = requestAnimationFrame(zoomStep);
    }
  }

  onMount(() => {
    let cancelled = false;
    let resize: ResizeObserver | undefined;

    (async () => {
      try {
        const [data, mod] = await Promise.all([api.readFile(path), import("../lib/pdf")]);
        pdfModule = mod;
        const pdf = await mod.loadPdf(data);
        if (cancelled) {
          void pdf.loadingTask.destroy();
          return;
        }
        // Page sizes up front so scrolling and the page counter are stable.
        const list: PageSize[] = await Promise.all(
          Array.from({ length: pdf.numPages }, async (_, i) => {
            const vp = (await pdf.getPage(i + 1)).getViewport({ scale: 1 });
            return { width: vp.width, height: vp.height };
          }),
        );
        doc = pdf;
        sizes = list;
        scale = fitScale();
        void initOutline(pdf);

        observer = new IntersectionObserver(
          (entries) => {
            for (const entry of entries) {
              const n = Number((entry.target as HTMLElement).dataset.page);
              if (entry.isIntersecting) {
                visible.add(n);
                void renderPage(n);
              } else {
                visible.delete(n);
              }
            }
          },
          { root: scroller, rootMargin: "800px 0px" },
        );
        // Pages beyond a few screens are released; coming back redraws them.
        keeper = new IntersectionObserver(
          (entries) => {
            for (const entry of entries) if (!entry.isIntersecting) release(Number((entry.target as HTMLElement).dataset.page));
          },
          { root: scroller, rootMargin: "3000px 0px" },
        );
        requestAnimationFrame(() =>
          scroller?.querySelectorAll("[data-page]").forEach((el) => {
            observer!.observe(el);
            keeper!.observe(el);
          }),
        );

        resize = new ResizeObserver(() => {
          if (fit) setScale(fitScale(), true);
        });
        resize.observe(scroller!);
      } catch (e) {
        error = message(e);
      }
    })();

    return () => {
      cancelled = true;
      clearTimeout(showTimer);
      clearTimeout(hideTimer);
      clearTimeout(settleTimer);
      clearTimeout(zoomTimer);
      cancelAnimationFrame(scrollFrame);
      cancelAnimationFrame(zoomFrame);
      observer?.disconnect();
      keeper?.disconnect();
      resize?.disconnect();
      for (const r of rendered.values()) r.task?.cancel();
      void doc?.loadingTask.destroy();
    };
  });
</script>

<svelte:window
  onkeydown={onKeydown}
  onkeydowncapture={(e) => e.key === "Control" && (ctrlDown = true)}
  onkeyupcapture={(e) => e.key === "Control" && (ctrlDown = false)}
  onblur={() => (ctrlDown = false)}
/>

<div class="pdf" class:with-outline={app.pdfOutlineOpen && !!doc} bind:this={root}>
  {#if error}
    <div class="state"><Icon name="warning" size={30} stroke={1.4} /><p>Could not open PDF: {error}</p></div>
  {:else if !doc}
    <div class="state"><span class="spinner"></span></div>
  {/if}

  <div class="scroller" class:zooming bind:this={scroller} onscroll={onScroll} onwheel={onWheel}>
    {#each sizes as size, i}
      <div
        class="page"
        data-page={i + 1}
        style:width="{size.width * scale}px"
        style:height="{size.height * scale}px"
      ></div>
    {/each}
  </div>

  {#if preview?.content}
    {@const dest = preview.dest}
    <div
      class="link-preview glass"
      class:above={!preview.below}
      style:left="{preview.x}px"
      style:top="{preview.y}px"
      style:width="{preview.width}px"
      style:height="{preview.height}px"
      role="dialog"
      aria-label="Link preview"
      tabindex="-1"
      onpointerenter={() => clearTimeout(hideTimer)}
      onpointerleave={() => hidePreview()}
    >
      <div class="sheet" bind:this={previewBox}></div>
      <button class="go" onclick={() => followLink({ dest })}>
        Go to page {preview.content.page}
        <Icon name="chevron-right" size={11} stroke={2.2} />
      </button>
    </div>
  {/if}

  {#if doc && app.pdfOutlineOpen}
    <aside class="outline glass" aria-label="Table of contents">
      <header>
        <h3>Contents</h3>
        <button
          class="icon-btn"
          title="Hide"
          onclick={() => {
            app.pdfOutlineOpen = false;
            app.saveWorkspace();
          }}><Icon name="xmark" size={13} stroke={2} /></button
        >
      </header>
      <div class="list" bind:this={outlineList} role="tree">
        {#if outline === null}
          <div class="empty"><span class="spinner"></span></div>
        {:else if !outline.length}
          <div class="empty">
            <Icon name="outline" size={26} stroke={1.4} />
            <p>This PDF has no table of contents.</p>
          </div>
        {:else}
          {#each rows as { item, depth } (item.id)}
            <div
              class="entry"
              class:current={item.id === currentId}
              class:bold={item.bold}
              class:italic={item.italic}
              class:dead={item.page === null && !item.url}
              style:padding-left="{6 + depth * 14}px"
              data-id={item.id}
              role="treeitem"
              aria-selected={item.id === currentId}
              aria-expanded={item.children.length ? !collapsed[item.id] : undefined}
            >
              {#if item.children.length}
                <button class="chevron" class:open={!collapsed[item.id]} aria-label={collapsed[item.id] ? "Expand" : "Collapse"} onclick={() => (collapsed[item.id] = !collapsed[item.id])}>
                  <Icon name="chevron-right" size={10} stroke={2.4} />
                </button>
              {:else}
                <span class="chevron"></span>
              {/if}
              <button class="title" title={item.title} onclick={() => openItem(item)}>
                <span class="text">{item.title}</span>
                {#if item.page !== null}<span class="pg">{item.page}</span>{:else if item.url}<Icon name="external" size={11} />{/if}
              </button>
            </div>
          {/each}
        {/if}
      </div>
    </aside>
  {/if}

  {#if doc && searchOpen}
    <div class="find glass" role="search">
      <Icon name="search" size={14} />
      <input
        bind:this={searchInput}
        bind:value={query}
        placeholder="Find in PDF"
        aria-label="Find in PDF"
        oninput={() => searchSoon(query)}
        onkeydown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            searchSoon.flush();
            step(e.shiftKey ? -1 : 1);
          }
        }}
      />
      <span class="count" aria-live="polite">
        {#if !query.trim()}
          {""}
        {:else if matches.length}
          {selected + 1} of {matches.length}{searching ? "+" : ""}
        {:else if searching}
          Searching…
        {:else if noText}
          No text
        {:else}
          Not found
        {/if}
      </span>
      <span class="nav">
        <button class="icon-btn" title="Previous match ({isMac ? "⇧⌘G" : "Shift+Enter"})" disabled={!matches.length} onclick={() => step(-1)}><Icon name="chevron-left" size={14} stroke={2} /></button>
        <button class="icon-btn" title="Next match ({isMac ? "⌘G" : "Enter"})" disabled={!matches.length} onclick={() => step(1)}><Icon name="chevron-right" size={14} stroke={2} /></button>
      </span>
      <button class="icon-btn" title="Done (Esc)" onclick={closeSearch}><Icon name="xmark" size={13} stroke={2} /></button>
    </div>
    {#if noText && !searching}
      <p class="find-note glass">This PDF has no selectable text — scanned pages can’t be searched.</p>
    {/if}
  {/if}

  {#if doc}
    <div class="controls glass">
      <button class="icon-btn" class:active={searchOpen} title="Find in PDF ({isMac ? "⌘F" : "Ctrl+F"})" onclick={() => (searchOpen ? closeSearch() : openSearch())}>
        <Icon name="search" size={16} />
      </button>
      <span class="divider"></span>
      <button class="icon-btn" title="Zoom out" onclick={() => setScale(scale / 1.2)}><Icon name="zoom-out" size={17} /></button>
      <button class="zoom" title="Fit width" onclick={() => setScale(fitScale(), true)}>{Math.round(scale * 100)}%</button>
      <button class="icon-btn" title="Zoom in" onclick={() => setScale(scale * 1.2)}><Icon name="zoom-in" size={17} /></button>
      <span class="divider"></span>
      <button class="icon-btn" class:active={fit} title="Fit width" onclick={() => setScale(fitScale(), true)}>
        <Icon name="fit-width" size={17} />
      </button>
      <span class="divider"></span>
      <input
        class="page-input"
        bind:value={pageInput}
        aria-label="Page"
        onkeydown={(e) => {
          if (e.key === "Enter") {
            const n = Math.max(1, Math.min(sizes.length, Number(pageInput) || 1));
            goTo(n);
            e.currentTarget.blur();
          }
        }}
      />
      <span class="total">of {sizes.length}</span>
    </div>
  {/if}
</div>

<style>
  .pdf {
    position: absolute;
    inset: 0;
    background: var(--surface);
  }
  .scroller {
    position: absolute;
    inset: 0;
    overflow: auto;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 16px;
    padding: 16px 16px 90px;
  }
  /* Kept cheap to repaint while scrolling: small shadows, no clipping, and
     pages out of view skip layout and painting. */
  .page {
    position: relative;
    flex: none;
    margin: 0 auto; /* centred, yet scrollable to both edges when wider than the view */
    background: #fff;
    border-radius: 3px;
    box-shadow: 0 0 0 0.5px rgba(0, 0, 0, 0.1), 0 1px 4px rgba(0, 0, 0, 0.1);
    content-visibility: auto;
  }
  .page :global(canvas) {
    display: block;
    width: 100%;
    height: 100%;
  }
  .zooming :global(.textLayer),
  .zooming :global(.linkLayer) {
    display: none; /* out of layout too: they hold thousands of elements */
  }
  .page :global(.page-error) {
    position: absolute;
    inset: 0;
    display: grid;
    place-items: center;
    padding: 24px;
    color: #8a8a8e;
    font-size: 13px;
    text-align: center;
  }
  /* Links sit above the text layer; selecting text that is a link isn't possible. */
  .page :global(.linkLayer) {
    position: absolute;
    inset: 0;
    pointer-events: none;
  }
  .page :global(.pdf-link) {
    position: absolute;
    pointer-events: auto;
    border-radius: 2px;
    cursor: pointer;
  }
  .page :global(.pdf-link:hover) {
    background: var(--accent-tint);
  }
  .link-preview {
    position: absolute;
    z-index: 4;
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 8px 8px 4px;
    border-radius: 14px;
    background: var(--glass-strong);
    box-shadow: var(--shadow-lg);
    animation: preview-in 140ms var(--ease-out);
  }
  .link-preview.above {
    transform: translateY(-100%);
  }
  @keyframes preview-in {
    from {
      opacity: 0;
    }
  }
  .link-preview .sheet {
    flex: 1;
    min-height: 0;
    overflow: auto;
    overscroll-behavior: contain;
    border-radius: 8px;
    background: #fff;
    box-shadow: 0 0 0 0.5px rgba(0, 0, 0, 0.1);
  }
  .link-preview .sheet :global(canvas) {
    display: block;
  }
  /* The reference, caption or section the link points to. */
  .link-preview .sheet :global(.preview-mark) {
    border-radius: 3px;
    background: rgb(255 214 10 / 0.32);
    box-shadow: 0 0 0 1.5px rgb(255 159 10 / 0.75);
    mix-blend-mode: multiply;
    pointer-events: none;
  }
  .link-preview .go {
    display: inline-flex;
    align-items: center;
    align-self: flex-end;
    gap: 3px;
    height: 24px;
    padding: 0 8px;
    border: 0;
    border-radius: var(--r-pill);
    background: transparent;
    color: var(--accent);
    font-size: 12px;
    font-weight: 500;
  }
  .link-preview .go:hover {
    background: var(--accent-tint);
  }
  .state {
    position: absolute;
    inset: 0;
    z-index: 2;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 8px;
    color: var(--label-3);
  }
  .controls {
    position: absolute;
    left: 50%;
    bottom: 18px;
    transform: translateX(-50%);
    display: flex;
    align-items: center;
    gap: 2px;
    padding: 4px 10px 4px 4px;
    border-radius: var(--r-pill);
    background: var(--glass-strong);
    box-shadow: var(--shadow-lg);
  }
  .controls .icon-btn {
    border-radius: 50%;
  }
  .zoom {
    min-width: 50px;
    height: 28px;
    border: 0;
    border-radius: var(--r-pill);
    background: transparent;
    color: var(--label);
    font-size: 12px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
  }
  .zoom:hover {
    background: var(--fill-2);
  }
  .divider {
    width: 0.5px;
    height: 18px;
    margin: 0 4px;
    background: var(--separator-strong);
  }
  .page-input {
    width: 38px;
    height: 24px;
    border: 0;
    border-radius: 6px;
    background: var(--fill-2);
    text-align: center;
    font-size: 12px;
    font-variant-numeric: tabular-nums;
    outline: none;
  }
  .page-input:focus {
    box-shadow: 0 0 0 2px var(--accent-tint-strong);
  }
  /* Table of contents: a floating panel like the notes' outline panel; the
     pages, zoom bar and find bar make room for it. */
  .with-outline .scroller {
    right: 290px;
  }
  .with-outline .controls {
    left: calc((100% - 290px) / 2);
  }
  .with-outline .find,
  .with-outline .find-note {
    right: 306px;
  }
  .outline {
    position: absolute;
    top: 10px;
    right: 10px;
    bottom: 10px;
    z-index: 3;
    display: flex;
    flex-direction: column;
    width: 270px;
    border-radius: 18px;
    background: var(--glass-strong);
    box-shadow: var(--shadow-lg);
    animation: outline-in 220ms var(--ease-out);
  }
  @keyframes outline-in {
    from {
      opacity: 0;
      transform: translateX(12px);
    }
  }
  .outline header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 12px 10px 6px 16px;
  }
  .outline h3 {
    margin: 0;
    font: 600 13px var(--font-display);
  }
  .outline header .icon-btn {
    width: 24px;
    height: 24px;
    border-radius: 50%;
  }
  .outline .list {
    flex: 1;
    overflow-y: auto;
    padding: 2px 8px 12px;
  }
  .outline .empty {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 8px;
    padding: 40px 16px;
    color: var(--label-3);
    text-align: center;
  }
  .outline .empty p {
    margin: 0;
    color: var(--label-2);
    font-size: 12px;
  }
  .entry {
    display: flex;
    align-items: center;
    border-radius: 7px;
  }
  .entry:hover {
    background: var(--fill-2);
  }
  .entry.current {
    background: var(--accent-tint);
  }
  .entry .chevron {
    display: grid;
    place-items: center;
    flex: none;
    width: 16px;
    height: 16px;
    padding: 0;
    border: 0;
    border-radius: 4px;
    background: none;
    color: var(--label-3);
    transition: transform var(--dur) var(--ease);
  }
  .entry .chevron.open {
    transform: rotate(90deg);
  }
  .entry .title {
    flex: 1;
    display: flex;
    align-items: baseline;
    gap: 8px;
    min-width: 0;
    padding: 5px 8px 5px 4px;
    border: 0;
    background: none;
    color: var(--label);
    font-size: 12.5px;
    line-height: 1.35;
    text-align: left;
  }
  .entry .text {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
  }
  .entry.current .title {
    color: var(--accent);
    font-weight: 600;
  }
  .entry.bold .text {
    font-weight: 600;
  }
  .entry.italic .text {
    font-style: italic;
  }
  .entry.dead .title {
    color: var(--label-3);
    cursor: default;
  }
  .entry .pg {
    flex: none;
    color: var(--label-3);
    font-size: 11px;
    font-variant-numeric: tabular-nums;
  }
  .find {
    position: absolute;
    top: 12px;
    right: 16px;
    z-index: 3;
    display: flex;
    align-items: center;
    gap: 4px;
    width: min(360px, calc(100% - 32px));
    height: 36px;
    padding: 0 4px 0 12px;
    border-radius: var(--r-pill);
    background: var(--glass-strong);
    box-shadow: var(--shadow-lg);
    color: var(--label-3);
    animation: find-in 160ms var(--ease-out);
  }
  @keyframes find-in {
    from {
      opacity: 0;
      transform: translateY(-6px);
    }
  }
  .find input {
    flex: 1;
    min-width: 0;
    border: 0;
    outline: none;
    background: none;
    color: var(--label);
    font: inherit;
    font-size: 13px;
  }
  .find .count {
    flex: none;
    color: var(--label-2);
    font-size: 12px;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .find .nav {
    display: flex;
  }
  .find .icon-btn {
    width: 26px;
    height: 26px;
    border-radius: 50%;
  }
  .find .icon-btn:disabled {
    opacity: 0.35;
  }
  .find-note {
    position: absolute;
    top: 56px;
    right: 16px;
    z-index: 3;
    margin: 0;
    padding: 8px 14px;
    border-radius: var(--r);
    background: var(--glass-strong);
    box-shadow: var(--shadow);
    color: var(--label-2);
    font-size: 12px;
  }
  /* Search highlights: yellow like Preview, the current match in orange. */
  .page :global(.textLayer .highlight) {
    --highlight-bg-color: rgb(255 214 10 / 0.45);
    --highlight-selected-bg-color: rgb(255 149 0 / 0.65);
  }
  .total {
    margin-left: 6px;
    color: var(--label-2);
    font-size: 12px;
    font-variant-numeric: tabular-nums;
  }
</style>
