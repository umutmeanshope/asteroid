// pdf.js, in the build this webview can run.
//
// The modern build calls recent JavaScript built-ins without checking for
// them (Math.sumPrecise, Map.prototype.getOrInsertComputed, Promise.try,
// Uint8Array.fromBase64/toHex). On a webview that lacks any of them, such as
// WKWebView on macOS with Safari 18, documents open but every page fails to
// draw and stays blank. The legacy build ships polyfills for these, so it is
// used there; webviews with everything get the smaller, faster modern build.
import "pdfjs-dist/web/pdf_viewer.css";
import modernWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import legacyWorkerUrl from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";

type Pdfjs = typeof import("pdfjs-dist");

/** True when this webview has every built-in the modern build relies on. */
function supportsModernBuild(): boolean {
  const has = (owner: object | undefined, name: string) => typeof (owner as Record<string, unknown> | undefined)?.[name] === "function";
  return (
    has(Math, "sumPrecise") &&
    has(Map.prototype, "getOrInsertComputed") &&
    has(WeakMap.prototype, "getOrInsertComputed") &&
    has(Promise, "try") &&
    has(Promise, "withResolvers") &&
    has(Uint8Array, "fromBase64") &&
    has(Uint8Array.prototype, "toHex") &&
    has(Uint8Array.prototype, "toBase64")
  );
}

/** Dev only: `?pdfjs=legacy` forces the legacy build, for testing it here. */
const forced = import.meta.env.DEV ? new URLSearchParams(location.search).get("pdfjs") : null;

export const pdfjsBuild: "modern" | "legacy" = forced === "legacy" || forced === "modern" ? forced : supportsModernBuild() ? "modern" : "legacy";

const pdfjs: Pdfjs =
  pdfjsBuild === "modern" ? await import("pdfjs-dist") : ((await import("pdfjs-dist/legacy/build/pdf.mjs")) as unknown as Pdfjs);

pdfjs.GlobalWorkerOptions.workerSrc = pdfjsBuild === "modern" ? modernWorkerUrl : legacyWorkerUrl;

/** Loads a PDF from bytes; runtime assets are served from /pdfjs/. */
export function loadPdf(data: ArrayBuffer) {
  return pdfjs.getDocument({
    data: new Uint8Array(data),
    wasmUrl: "/pdfjs/wasm/",
    cMapUrl: "/pdfjs/cmaps/",
    cMapPacked: true,
    standardFontDataUrl: "/pdfjs/standard_fonts/",
    iccUrl: "/pdfjs/iccs/",
  }).promise;
}

export { pdfjs };
export type { PDFDocumentProxy, PDFPageProxy, RenderTask } from "pdfjs-dist";
