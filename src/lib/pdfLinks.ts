// Clickable links on a rendered PDF page: web links open in the browser,
// internal links (citations, "see Section 4.3", footnotes) jump within the PDF.
import type { PDFPageProxy } from "./pdf";

type PageViewport = ReturnType<PDFPageProxy["getViewport"]>;

export type LinkTarget = { url: string } | { dest: unknown };

/** Only protocols that make sense to hand to the system. */
const SAFE = /^(https?:|mailto:)/i;

export interface LinkHandlers {
  /** A link was clicked. */
  open: (target: LinkTarget) => void;
  /** The pointer went onto an internal link. */
  hover?: (target: { dest: unknown }, link: HTMLElement) => void;
  /** The pointer left an internal link. */
  leave?: () => void;
}

/**
 * Adds one transparent anchor per link annotation to `container`, positioned
 * over the link's rectangle.
 */
export async function renderLinks(page: PDFPageProxy, viewport: PageViewport, container: HTMLElement, on: LinkHandlers): Promise<void> {
  const annotations = await page.getAnnotations({ intent: "display" });
  for (const a of annotations) {
    if (a.subtype !== "Link" || !Array.isArray(a.rect)) continue;
    let target: LinkTarget | null = null;
    if (typeof a.url === "string" && SAFE.test(a.url)) target = { url: a.url };
    else if (a.dest) target = { dest: a.dest };
    if (!target) continue;

    const [x1, y1] = viewport.convertToViewportPoint(a.rect[0], a.rect[1]);
    const [x2, y2] = viewport.convertToViewportPoint(a.rect[2], a.rect[3]);
    const link = document.createElement("a");
    link.className = "pdf-link";
    link.style.left = `${Math.min(x1, x2)}px`;
    link.style.top = `${Math.min(y1, y2)}px`;
    link.style.width = `${Math.abs(x2 - x1)}px`;
    link.style.height = `${Math.abs(y2 - y1)}px`;
    if ("url" in target) {
      link.href = target.url;
      link.title = target.url;
    } else {
      const internal = target;
      link.href = "#";
      link.addEventListener("pointerenter", () => on.hover?.(internal, link));
      link.addEventListener("pointerleave", () => on.leave?.());
    }
    const chosen = target;
    link.addEventListener("click", (e) => {
      e.preventDefault();
      on.open(chosen);
    });
    container.append(link);
  }
}
