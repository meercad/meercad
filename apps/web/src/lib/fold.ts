/**
 * iPhone Duo: the fold of the inner display. Partly open (held like a book, or standing like a small
 * laptop) the fold divides the screen, and nothing that has to be read or tapped belongs on it. The
 * iOS app reports the fold's region (FoldBridge.swift), in the web view's points, which are the page's
 * CSS pixels; flat, closed and on every other device there is none.
 *
 * `html[data-fold="vertical" | "horizontal"]` and `--fold-start` / `--fold-end` (px from the left or
 * top edge) let the stylesheet keep centred dialogs off it: to the right of a fold that runs top to
 * bottom, above one that runs across.
 */

export interface FoldRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Fold {
  /** The direction the fold runs: top to bottom ("vertical") or left to right ("horizontal"). */
  axis: "vertical" | "horizontal";
  /** Where the fold's region begins and ends, across it (px from the left or the top edge). */
  start: number;
  end: number;
}

const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

/** The fold from the region the app reports, or null if there is none worth avoiding in the view. */
export function foldFrom(
  rect: FoldRect | null | undefined,
  viewWidth: number,
  viewHeight: number,
): Fold | null {
  if (!rect || ![rect.x, rect.y, rect.width, rect.height].every(finite)) return null;
  if (rect.width <= 0 && rect.height <= 0) return null;

  // A fold runs the long way of its region: tall and thin is the book pose, wide and flat the laptop.
  const vertical = rect.height >= rect.width;
  const [start, end, size] = vertical
    ? [rect.x, rect.x + rect.width, viewWidth]
    : [rect.y, rect.y + rect.height, viewHeight];
  // Outside the view, or so near an edge that a side would be too small to hold anything: ignore it.
  const lo = Math.max(0, start);
  const hi = Math.min(size, end);
  if (hi <= lo || lo < size * 0.2 || hi > size * 0.8) return null;

  return { axis: vertical ? "vertical" : "horizontal", start: Math.round(lo), end: Math.round(hi) };
}

let reported: FoldRect | null = null;

function apply(): void {
  const root = document.documentElement;
  const fold = foldFrom(reported, innerWidth, innerHeight);

  if (!fold) {
    delete root.dataset["fold"];
    root.style.removeProperty("--fold-start");
    root.style.removeProperty("--fold-end");

    return;
  }

  root.dataset["fold"] = fold.axis;
  root.style.setProperty("--fold-start", `${fold.start}px`);
  root.style.setProperty("--fold-end", `${fold.end}px`);
}

/** Called by the iOS app (FoldBridge.swift) whenever the fold appears, moves or goes. */
export function setFold(rect: FoldRect | null): void {
  reported = rect;
  apply();
}

/** Listens for the app's reports; a report that came before the page was ready is kept on window. */
export function installFold(): void {
  if (typeof window === "undefined") return;

  const w = window as unknown as { meercadFold?: FoldRect | null; meercadSetFold?: typeof setFold };
  w.meercadSetFold = setFold;
  addEventListener("resize", apply);
  setFold(w.meercadFold ?? null);
}
