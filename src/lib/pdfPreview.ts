// Previews of where an internal PDF link goes (a reference, figure, equation
// or section): the target's column of the page, rendered and scrollable, with
// the target itself marked.
//
// The marked part is found from the page's text: the destination gives a page, a top
// and usually a left edge; from there we take the column the destination is in
// and the lines below its top until the next entry starts (the next "[56]" or
// "57." label, the next line back at a hanging indent, a paragraph gap, or a
// line limit). Destinations with no text right below them (figures) get a
// fixed-height mark instead.
import type { PDFDocumentProxy, PDFPageProxy } from "./pdf";

export interface Region {
  page: number;
  /** PDF units, origin at the bottom left. */
  left: number;
  right: number;
  top: number;
  bottom: number;
}

interface Item {
  str: string;
  x: number;
  y: number;
  w: number;
  h: number;
  font: string;
}

interface Line {
  y: number;
  h: number;
  x: number;
  right: number;
  first: string;
  /** The line's text, in the destination's column. */
  text: string;
  /** Font of the line's longest run of text. */
  font: string;
}

const MAX_LINES = 9;
const PAD = 4;
/** A label that starts a numbered entry: [12], [12a], [Ab12], 12. or 12) */
const LABEL = /^(\[[^\]\s]{1,12}\]|\d{1,4}[.)])$/;

async function items(page: PDFPageProxy): Promise<Item[]> {
  const content = await page.getTextContent();
  const out: Item[] = [];
  for (const it of content.items) {
    if (!("str" in it) || !it.str.trim()) continue;
    const h = it.height || Math.hypot(it.transform[2], it.transform[3]);
    out.push({ str: it.str.trim(), x: it.transform[4], y: it.transform[5], w: it.width, h, font: it.fontName });
  }
  return out;
}

/** Where the right column starts on a two-column page, or null. Many lines
 *  starting at the same x a little right of the middle is a second column. */
function columnSplit(all: Item[], width: number): number | null {
  const starts = new Map<number, number>();
  for (const it of all) {
    if (it.x < width * 0.45 || it.x > width * 0.62) continue;
    const x = Math.round(it.x);
    starts.set(x, (starts.get(x) ?? 0) + 1);
  }
  let best: [number, number] | null = null;
  for (const [x, n] of starts) if (!best || n > best[1]) best = [x, n];
  if (!best || best[1] < 8) return null;
  // Labels like "[118]" can start a little left of the column's text.
  return Math.min(...[...starts.keys()].filter((x) => x <= best![0] && best![0] - x < 25 && starts.get(x)! >= 3));
}

/** Groups items into lines (top to bottom), keeping only the part of each line
 *  in the destination's column: items from `left` rightward until a gutter.
 *  In the left column of a two-column page, a line stops where the right column
 *  starts unless it runs straight across (a full-width caption or equation). */
function linesIn(all: Item[], left: number, top: number, split: number | null): Line[] {
  const leftColumn = split !== null && left < split - 2;
  const byLine = new Map<number, Item[]>();
  for (const it of all) {
    if (it.x < left - 2) continue;
    // Below the destination: the line's top no higher than half a line above it.
    if (it.y + it.h / 2 > top) continue;
    const key = Math.round(it.y);
    const near = [key, key - 1, key + 1].find((k) => byLine.has(k)) ?? key;
    (byLine.get(near) ?? byLine.set(near, []).get(near)!).push(it);
  }
  const lines: Line[] = [];
  for (const [, row] of [...byLine].sort((a, b) => b[0] - a[0])) {
    row.sort((a, b) => a.x - b.x);
    if (leftColumn && row[0].x >= split! - 3) continue; // only right-column text here
    let right = row[0].x + row[0].w;
    let end = 1;
    for (; end < row.length; end++) {
      const gap = row[end].x - right;
      if (gap > 3 * row[end].h) break;
      if (leftColumn && row[end].x >= split! - 3 && gap >= 5) break; // the gutter

      right = Math.max(right, row[end].x + row[end].w);
    }
    const run = row.slice(0, end);
    lines.push({
      y: row[0].y,
      h: Math.max(...run.map((r) => r.h)),
      x: row[0].x,
      right,
      first: row[0].str.split(/\s/)[0],
      text: run.map((r) => r.str).join(" "),
      font: run.reduce((a, b) => (b.str.length > a.str.length ? b : a)).font,
    });
  }
  return lines;
}

const fold = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

/** The author a citation destination is named after: "cite.obermeyer16" →
 *  "obermeyer", "dieMar95.cite" → "die", "bib14" → null. */
function authorHint(name: string | undefined): string | null {
  if (!name || !/cite|bib|ref/i.test(name)) return null;
  const word = name.replace(/cite|bibr?|ref/gi, " ").match(/[A-Za-z\u00C0-\u024F]{3,}/)?.[0];
  return word ? fold(word.replace(/(?<=[a-z])[A-Z].*$/, "")) : null;
}

/**
 * Some PDFs (often publisher re-exports) have every destination shifted from
 * where the entry really is. For citation destinations named after an author,
 * finds the nearest text starting with that name, preferring the first one
 * below the destination, and returns where its line begins.
 */
function byAuthor(all: Item[], hint: string, top: number, split: number | null): { top: number; left: number } | null {
  // In a numbered list, only a name right after an entry's label starts an
  // entry; "Scikit-learn" in the middle of [125] doesn't.
  // Labels start their line: "162." in "vol. 162. PMLR" isn't one.
  const lineStart = (it: Item) => !all.some((o) => o !== it && o.str.trim() && Math.abs(o.y - it.y) < 1.5 && o.x < it.x && it.x - (o.x + o.w) < 15);
  const labels = all.filter((it) => LABEL.test(it.str.split(/\s/)[0]) && lineStart(it));
  const startsEntry = (it: Item) => labels.length < 3 || labels.some((l) => Math.abs(l.y - it.y) < 1.5 && l.x < it.x && it.x - l.x < 40);
  const hits = all.filter((it) => fold(it.str).startsWith(hint) && startsEntry(it));
  if (!hits.length) return null;
  const below = hits.filter((it) => it.y + it.h / 2 <= top + 1).sort((a, b) => b.y - a.y);
  const hit = below[0] ?? hits.sort((a, b) => Math.abs(a.y - top) - Math.abs(b.y - top))[0];
  return { top: hit.y + hit.h + 0.3, left: split !== null && hit.x >= split ? split : 0 };
}

export interface Target {
  /** The part to mark: the reference entry, caption or opening lines. */
  mark: Region;
  /** What the preview shows: the mark's column, top to bottom of the page. */
  view: Region;
  /** Text size around the mark, in PDF units. */
  fontSize: number;
}

/** What a destination's preview shows and marks. `name` is the destination's
 *  name, when it has one; it helps find references in PDFs with shifted links. */
export async function findTarget(doc: PDFDocumentProxy, pageNo: number, top: number | null, left: number | null, name?: string): Promise<Target> {
  const page = await doc.getPage(pageNo);
  const [, , width, height] = page.view;
  const all = await items(page);
  const split = columnSplit(all, width);
  const mark = markRegion(all, pageNo, width, height, split, top, left, name);
  const sizes = all.filter((it) => it.y <= mark.top && it.y >= mark.bottom && it.x >= mark.left && it.x < mark.right).map((it) => it.h);
  const fontSize = sizes.length ? sizes.sort((a, b) => a - b)[sizes.length >> 1] : 10;
  // The column the mark is in, trimmed to its text's side margins.
  const inRight = split !== null && mark.left + PAD >= split - 1;
  const [lo, hi] = split === null ? [0, width] : inRight ? [split - 1, width] : [0, split - 1];
  const col = all.filter((it) => it.x >= lo && it.x < hi);
  const textLeft = col.length ? Math.min(...col.map((it) => it.x)) : lo;
  // Full-width captions start in the left column; they don't widen it.
  const textRight = col.length ? Math.min(hi === width ? width : hi + 2, Math.max(...col.map((it) => it.x + it.w))) : hi;
  // A little margin, but not into the other column (unless the mark is there).
  const minLeft = split !== null && inRight ? Math.min(split - 3, mark.left) : 0;
  const maxRight = split !== null && !inRight ? Math.max(split - 3, mark.right) : width;
  const view = {
    page: pageNo,
    left: Math.max(minLeft, Math.min(textLeft, mark.left + PAD) - 8),
    right: Math.min(maxRight, Math.max(textRight, mark.right - PAD) + 8),
    top: height,
    bottom: 0,
  };
  return { mark, view, fontSize };
}

function markRegion(all: Item[], pageNo: number, width: number, height: number, split: number | null, top: number | null, left: number | null, name?: string): Region {
  let t = top ?? height;
  // Work in the destination's column. Some destinations give a left edge in
  // the middle or at the far right of it (equation numbers).
  const columnOf = (x: number) => (split !== null && x >= split - 3 ? split : 0);
  if (left !== null) left = columnOf(left);

  if (isFootnote(name)) {
    const found = footnoteAt(all, name!, height, split, columnOf);
    if (found) return markLines(all, pageNo, width, height, found);
  }
  if (isCaption(name)) {
    const found = captionNear(all, name!, t, split, columnOf);
    if (found) return markLines(all, pageNo, width, height, found);
  }

  const hint = authorHint(name);
  const found = hint ? byAuthor(all, hint, t, split) : null;
  if (found) {
    t = found.top;
    left = found.left;
  }
  // Section links mark the heading. Some PDFs point at the heading, others at
  // the first line under it, so a heading just above the destination counts.
  if (isSection(name)) {
    // Leave out running headers (journal name, authors, page number).
    const around = linesIn(all, left ?? 0, Math.min(t + 40, height * 0.93), split);
    const start = around.findIndex((l) => l.y + l.h / 2 <= t);
    const candidates = start === -1 ? around.slice(-1) : [around[start], around[start - 1]];
    const number = sectionNumber(name);
    const numbered = (l: Line) => number === null || new RegExp(`^${number.replace(/\./g, "\\.")}\\.?\\s+\\p{L}`, "u").test(l.text);
    let source = around;
    let heading = candidates.find(
      (l, i) => l && isHeading(l, around[around.indexOf(l) + 1]) && numbered(l) && (i === 0 || l.y - candidates[0]!.y < 4 * l.h),
    );
    // The name says which section: find that number's heading anywhere on the page.
    if (!heading && number !== null) {
      const columns = split === null ? [0] : [0, split];
      for (const col of columns) {
        if (heading) break;
        const ls = linesIn(all, col, height * 0.93, split);
        const columnRight = Math.max(...ls.map((l) => l.right));
        // A heading doesn't fill its line, unlike a numbered list item.
        heading = ls.find((l, i) => numbered(l) && l.right < columnRight - 20 && (!ls[i + 1] || ls[i + 1].font !== l.font));
        if (heading) source = ls;
      }
    }
    // Shifted or page-level destinations: the first clearly numbered heading
    // further down (numbered and set apart in its own font).
    if (number === null) {
      heading ??= around.slice(Math.max(0, start)).find((l, i, rest) => NUMBERED.test(l.text) && !!rest[i + 1] && rest[i + 1].font !== l.font);
    }
    if (heading) {
      const kept = [heading];
      // A long heading may wrap: following lines in the same font, close below.
      for (let i = source.indexOf(heading) + 1; i < source.length && kept.length < 3; i++) {
        const prev = kept[kept.length - 1];
        if (source[i].font !== heading.font || prev.y - source[i].y > 1.6 * prev.h) break;
        kept.push(source[i]);
      }
      return markLines(all, pageNo, width, height, kept);
    }
    // No heading to be found (a wrong destination): mark nothing rather than
    // a random paragraph.
    return { page: pageNo, left: left ?? 0, right: left ?? 0, top: t, bottom: t };
  }

  if (isEquation(name)) {
    const found = equationAt(all, left ?? 0, t, split);
    if (found) return markLines(all, pageNo, width, height, found);
  }

  const lines = linesIn(all, left ?? 0, t, split);

  const first = lines[0];
  // Nothing in reach below the destination: probably a figure or table.
  if (!first || t - (first.y + first.h) > 3 * first.h) {
    const l = left ?? 0;
    return {
      page: pageNo,
      left: Math.max(0, l - PAD),
      right: split !== null && l < split ? split - PAD : width,
      top: Math.min(height, t + PAD),
      bottom: Math.max(0, t - 260),
    };
  }

  const labelled = LABEL.test(first.first);
  const hanging = !labelled && lines[1] !== undefined && lines[1].x > first.x + 3;
  const kept = [first];
  for (let i = 1; i < lines.length && kept.length < MAX_LINES; i++) {
    const line = lines[i];
    const prev = kept[kept.length - 1];
    if (prev.y - line.y > 1.9 * Math.max(prev.h, line.h)) break; // paragraph gap
    if (labelled && LABEL.test(line.first)) break; // next numbered entry
    if (hanging && Math.abs(line.x - first.x) < 2) break; // next hanging entry
    kept.push(line);
  }
  return markLines(all, pageNo, width, height, kept);
}

/** Footnote destinations: "Hfootnote.4", "fn12", "footnote3". Not table notes. */
function isFootnote(name: string | undefined): boolean {
  return !!name && /footnote|(^|[._:-])fn\d/i.test(name) && !/tbl|tab/i.test(name);
}

/**
 * The footnote a footnote destination is for. Some PDFs point these at the
 * superscript in the text rather than the note, so this looks for the note
 * itself: its number in small type at the start of a line, low on the page.
 */
function footnoteAt(all: Item[], name: string, height: number, split: number | null, columnOf: (x: number) => number): Line[] | null {
  const n = name.match(/(\d+)$/)?.[1];
  if (!n) return null;
  const body = all.map((it) => it.h).sort((a, b) => a - b)[all.length >> 1] ?? 10;
  const atLineStart = (it: Item) => !all.some((o) => o !== it && Math.abs(o.y - it.y) < 2.5 && o.x < it.x && it.x - (o.x + o.w) < 4);
  // The note's text follows its number: a word, right after it on that line.
  const textAfter = (it: Item) =>
    it.str.startsWith(n + " ") || all.some((o) => Math.abs(o.y - it.y) < 3 && o.x > it.x && o.x - (it.x + it.w) < 6 && /^\p{L}/u.test(o.str));
  const marks = all.filter((it) => (it.str === n || it.str.startsWith(n + " ")) && it.h < body * 0.95 && it.y < height * 0.5 && atLineStart(it) && textAfter(it));
  const note = marks.sort((a, b) => a.y - b.y)[0];
  if (!note) return null;
  const lines = linesIn(all, columnOf(note.x), note.y + note.h + 0.5, split);
  const first = lines[0];
  if (!first) return null;
  const bare = /^\d{1,3}$/.test(first.text);
  const kept = [first];
  for (let i = 1; i < lines.length && kept.length < 16; i++) {
    const line = lines[i];
    const prev = kept[kept.length - 1];
    if (prev.y - line.y > 1.9 * Math.max(prev.h, line.h)) break;
    if (!(i === 1 && bare) && /^\d{1,3}$/.test(line.first)) break; // the next note
    kept.push(line);
  }
  return kept;
}

/** Equation destinations: "fd9012" (Elsevier display formulas), "eq3", "equation.2.5". */
function isEquation(name: string | undefined): boolean {
  return !!name && /(^|[._:-])(fd|eq|equation|disp)(?=[\d._:-]|$)/i.test(name);
}

/**
 * A displayed equation. Destinations may point at its first row or at the row
 * with its number, so this takes the rows around the destination that aren't
 * prose, up to the "(n)" number. Rows of one display sit close together; a
 * display is set off from the text around it by extra space.
 */
function equationAt(all: Item[], left: number, t: number, split: number | null): Line[] | null {
  const lines = linesIn(all, left, Infinity, split);
  const prose = (l: Line) => /\p{L}{3,}[,;:]?\s+\p{L}{2,}[,;:]?\s+\p{L}{2,}/u.test(l.text.replace(/[\u{1D400}-\u{1D7FF}]/gu, "#"));
  // "...is defined by:" leads into a display but isn't part of it.
  const display = (l: Line) => (!prose(l) && !/:$/.test(l.text)) || /\(\d+[a-z]?\)$/.test(l.text);
  const start = lines.findIndex((l) => l.y + l.h / 2 <= t + 1);
  if (start === -1 || !display(lines[start])) return null;
  let a = start;
  let b = start;
  const close = (upper: Line, lower: Line) => {
    const gap = upper.y - lower.y;
    const h = Math.max(upper.h, lower.h);
    return gap < 1.5 * h || (gap < 2.6 * h && !prose(upper) && !prose(lower));
  };
  // Up while the rows above are part of the same display and not yet numbered.
  while (a > 0 && display(lines[a - 1]) && close(lines[a - 1], lines[a]) && !/\(\d+[a-z]?\)$/.test(lines[a - 1].text)) a--;
  // Down until the numbered row.
  while (b + 1 < lines.length && !/\(\d+[a-z]?\)$/.test(lines[b].text) && display(lines[b + 1]) && close(lines[b], lines[b + 1])) b++;
  // Sub- and superscripts make many short lines; cap by height, not count.
  const rows = lines.slice(a, b + 1).filter((l, _, r) => r[0].y - l.y < 320);
  // Include the equation number, set apart at the column's right edge.
  const limit = split !== null && left < split - 2 ? split - 3 : Infinity;
  for (const row of rows) {
    const num = all.find((it) => /^\(\d+[a-z]?\)$/.test(it.str) && Math.abs(it.y - row.y) < 3 && it.x > row.right && it.x < limit);
    if (num) row.right = num.x + num.w;
  }
  return rows;
}

/** Figure and table destinations: "fig9031", "tab9040", "figure.3", "table.caption.2". */
function isCaption(name: string | undefined): boolean {
  return !!name && /(^|[._:-])(fig|figure|tab|table|tbl)(?!fn)/i.test(name);
}

/** The caption a figure or table destination is for: the nearest line starting
 *  "Fig."/"Figure" or "Table" a little above or below the destination. */
function captionNear(all: Item[], name: string, t: number, split: number | null, columnOf: (x: number) => number): Line[] | null {
  const word = /fig/i.test(name) ? /^(Fig\.?|Figure)(\s*\d|$)/ : /^(Table|Tab\.)(\s*\d|$)/;
  const starts = all.filter((it) => word.test(it.str) && it.y + it.h > t - 45 && it.y < t + 30);
  const cap = starts.sort((a, b) => Math.abs(a.y + a.h - t) - Math.abs(b.y + b.h - t))[0];
  if (!cap) return null;
  const lines = linesIn(all, columnOf(cap.x), cap.y + cap.h + 0.5, split).filter((l) => l.x >= cap.x - 2);
  const first = lines[0];
  if (!first) return null;
  const kept = [first];
  for (let i = 1; i < lines.length && kept.length < 7; i++) {
    const line = lines[i];
    const prev = kept[kept.length - 1];
    // Captions are tight paragraphs set flush; a table or figure follows.
    if (prev.y - line.y > 1.55 * Math.max(prev.h, line.h) || Math.abs(line.x - first.x) > 3) break;
    kept.push(line);
  }
  return kept;
}

/** The section number a destination's name gives: "section.4.3" → "4.3",
 *  "sec3" → "3"; null for names like "sec9055" (an internal id, not a number). */
function sectionNumber(name: string | undefined): string | null {
  const n = name?.match(/(?:sec|section|chapter|chap)[.:_-]?(\d{1,2}(?:\.\d{1,2})*)$/i)?.[1];
  return n ?? null;
}

/** Destinations named like sections: "sec9055", "section.4.3", "subsection.2.1", "chapter.3". */
function isSection(name: string | undefined): boolean {
  return !!name && /(^|[._:-])(sub)*(sec|section|chapter|chap|ch)\b|^sec\d|^s\d+(\.\d+)*$/i.test(name);
}

/** A section heading: numbered ("4.3. The DNN model", "IV. Results", "A. Data")
 *  or set in a different font from the line after it. */
const NUMBERED = /^(\d+(\.\d+)*\.?|[A-Z]\.|[IVX]+\.)\s+\p{L}/u;

function isHeading(line: Line, next: Line | undefined): boolean {
  if (NUMBERED.test(line.text)) return true;
  return !!next && line.font !== next.font && line.text.length < 120;
}

/** The region covering `kept` lines, stopping short of the lines around them. */
function markLines(all: Item[], pageNo: number, width: number, height: number, kept: Line[]): Region {
  const first = kept[0];
  const last = kept[kept.length - 1];
  const lo = Math.min(...kept.map((l) => l.x)) - 2;
  const hi = Math.max(...kept.map((l) => l.right));
  // Stop the crop short of the descenders of the line above.
  const above = all.filter((it) => it.y > first.y + 1 && it.x >= lo && it.x < hi).reduce<Item | null>((a, it) => (!a || it.y < a.y ? it : a), null);
  const ceiling = above ? above.y - above.h * 0.3 : Infinity;
  // ...and of the ascenders of the line below.
  const below = all.filter((it) => it.y < last.y - 1 && it.x >= lo && it.x < hi).reduce<Item | null>((a, it) => (!a || it.y > a.y ? it : a), null);
  const floor = below ? below.y + below.h * 0.8 : 0;
  return {
    page: pageNo,
    left: Math.max(0, Math.min(...kept.map((l) => l.x)) - PAD),
    right: Math.min(width, Math.max(...kept.map((l) => l.right)) + PAD),
    top: Math.min(height, ceiling, first.y + first.h + PAD),
    bottom: Math.max(0, floor, last.y - last.h * 0.3 - PAD),
  };
}

export interface RenderedTarget {
  /** The rendered view with the mark drawn over it. */
  element: HTMLElement;
  /** CSS px size of the element. */
  width: number;
  /** Where the mark is, in CSS px from the element's top left. */
  markTop: number;
  markLeft: number;
  markHeight: number;
}

/** Text in previews is drawn at least this size (CSS px), if `fit` allows. */
const READABLE = 11.5;

/** Renders a target's view with its mark highlighted: `fit` CSS px wide, or
 *  wider when that would make the text too small to read. */
export async function renderTarget(doc: PDFDocumentProxy, target: Target, fit: number): Promise<RenderedTarget> {
  const { view, mark } = target;
  const scale = Math.min(2, Math.max(fit / (view.right - view.left), READABLE / target.fontSize));
  const canvas = await renderRegion(doc, view, scale);
  const element = document.createElement("div");
  element.className = "preview-page";
  element.style.position = "relative";
  const highlight = document.createElement("div");
  highlight.className = "preview-mark";
  const markTop = (view.top - mark.top) * scale;
  const markHeight = (mark.top - mark.bottom) * scale;
  Object.assign(highlight.style, {
    position: "absolute",
    left: `${(mark.left - view.left) * scale}px`,
    top: `${markTop}px`,
    width: `${(mark.right - mark.left) * scale}px`,
    height: `${markHeight}px`,
  });
  element.append(canvas);
  if (markHeight > 0) element.append(highlight);
  return { element, width: (view.right - view.left) * scale, markTop, markLeft: (mark.left - view.left) * scale, markHeight };
}

/** Renders a region of a page to a canvas at `scale`. */
export async function renderRegion(doc: PDFDocumentProxy, region: Region, scale: number): Promise<HTMLCanvasElement> {
  const page = await doc.getPage(region.page);
  const w = region.right - region.left;
  const h = region.top - region.bottom;
  const base = page.getViewport({ scale });
  const [ox, oy] = base.convertToViewportPoint(region.left, region.top);
  const viewport = page.getViewport({ scale, offsetX: -ox, offsetY: -oy });
  const ratio = window.devicePixelRatio || 1;
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(w * scale * ratio);
  canvas.height = Math.ceil(h * scale * ratio);
  canvas.style.width = `${w * scale}px`;
  canvas.style.height = `${h * scale}px`;
  await page.render({ canvas, viewport, transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : undefined }).promise;
  return canvas;
}
