/** The iPhone Duo's fold, as the iOS app reports it, and the switch the stylesheet follows. */
import { afterEach, describe, expect, it } from "vitest";
import { foldFrom, installFold, setFold } from "./fold";

// The inner display in points (iOS 27.1 simulator): 951 × 669 on its side, 669 × 951 upright.
// The fold's region is 40 pt wide around a line through the middle.
describe("foldFrom", () => {
  it("held like a book, the fold runs top to bottom", () => {
    expect(foldFrom({ x: 455.5, y: 0, width: 40, height: 669 }, 951, 669)).toEqual({
      axis: "vertical",
      start: 456,
      end: 496,
    });
  });

  it("standing like a laptop, it runs across", () => {
    expect(foldFrom({ x: 0, y: 455.5, width: 669, height: 40 }, 669, 951)).toEqual({
      axis: "horizontal",
      start: 456,
      end: 496,
    });
  });

  it("is clipped to the view", () => {
    expect(foldFrom({ x: 300, y: -20, width: 40, height: 900 }, 951, 669)).toEqual({
      axis: "vertical",
      start: 300,
      end: 340,
    });
  });

  it("nothing reported, nothing usable, or so near an edge that a side would hold nothing: no fold", () => {
    expect(foldFrom(null, 951, 669)).toBeNull();
    expect(foldFrom(undefined, 951, 669)).toBeNull();
    expect(foldFrom({ x: 0, y: 0, width: 0, height: 0 }, 951, 669)).toBeNull();
    expect(foldFrom({ x: Number.NaN, y: 0, width: 40, height: 669 }, 951, 669)).toBeNull();
    expect(foldFrom({ x: 20, y: 0, width: 40, height: 669 }, 951, 669)).toBeNull();
    expect(foldFrom({ x: 900, y: 0, width: 40, height: 669 }, 951, 669)).toBeNull();
    expect(foldFrom({ x: 1200, y: 0, width: 40, height: 669 }, 951, 669)).toBeNull();
  });
});

describe("setFold", () => {
  const root = () => document.documentElement;
  afterEach(() => setFold(null));

  it("marks the page and gives the stylesheet the fold's edges, and takes them away again", () => {
    Object.assign(window, { innerWidth: 951, innerHeight: 669 });
    setFold({ x: 455.5, y: 0, width: 40, height: 669 });
    expect(root().dataset["fold"]).toBe("vertical");
    expect(root().style.getPropertyValue("--fold-start")).toBe("456px");
    expect(root().style.getPropertyValue("--fold-end")).toBe("496px");

    setFold(null);
    expect(root().dataset["fold"]).toBeUndefined();
    expect(root().style.getPropertyValue("--fold-start")).toBe("");
  });

  it("takes a report the app made before the page was ready, and answers the app's later calls", () => {
    Object.assign(window, { innerWidth: 669, innerHeight: 951 });

    const w = window as unknown as { meercadFold?: unknown; meercadSetFold?: (r: unknown) => void };
    w.meercadFold = { x: 0, y: 455.5, width: 669, height: 40 };
    installFold();
    expect(root().dataset["fold"]).toBe("horizontal");

    w.meercadSetFold!(null);
    expect(root().dataset["fold"]).toBeUndefined();
    delete w.meercadFold;
  });
});
