/**
 * meerCAD Pro's limit (proLimit.ts): two own designs are free, examples and test projects do not count,
 * and any Pro product lifts the limit.
 */
import { describe, expect, it } from "vitest";
import { FREE_DESIGNS, isPro, mayMakeDesign, ownDesigns, PRO_PRODUCTS } from "./proLimit";

const project = (id: string, name: string) => ({ id, name });

describe("own designs", () => {
  it("leave out copies of the examples, also numbered and in another language, and test projects", () => {
    const projects = [
      project("a", "Bracket"),
      project("b", "Flange"),
      project("c", "flange 2"),
      project("d", "Flansch (3)"),
      project("e", "Fit test"),
      project(".tests/x", "Anything"),
      project("f", "Flange holder"),
    ];

    expect(
      ownDesigns(projects, ["Flange", "Flansch", "Fit test"], (id) => id.startsWith(".tests/")).map(
        (p) => p.id,
      ),
    ).toEqual(["a", "f"]);
    expect(ownDesigns(projects, []).length).toBe(7);
  });
});

describe("the limit", () => {
  it("lets two designs be made for free, more only with Pro", () => {
    expect(FREE_DESIGNS).toBe(2);
    expect(mayMakeDesign(0, false)).toBe(true);
    expect(mayMakeDesign(1, false)).toBe(true);
    expect(mayMakeDesign(2, false)).toBe(false);
    expect(mayMakeDesign(9, true)).toBe(true);
  });

  it("is lifted by any of the three Pro products, not by others", () => {
    expect(isPro([])).toBe(false);
    expect(isPro(["something.else"])).toBe(false);

    for (const id of Object.values(PRO_PRODUCTS)) expect(isPro([id])).toBe(true);
  });
});
