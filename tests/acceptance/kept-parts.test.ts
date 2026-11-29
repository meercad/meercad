/**
 * The finished parts of a design, kept as bytes and read again (snapshot.ts): what a project opens
 * from without being built.
 */
import { describe, expect, it } from "vitest";
import { clearances, exportMeshes, keepParts, measure, partsState, type KeptPart } from "@meercad/kernel";
import { writeStl } from "@meercad/io";
import type { Feature } from "@meercad/schema";
import { circle, doc, getOcct, newSession, rect, sketch } from "./helpers.js";

/** A plate with a hole and rounded top, a pin beside it, the plate mirrored, and a small mesh part. */
async function design(): Promise<Feature[]> {
  const box = await newSession();
  box.rebuild(
    doc([{ id: "b", op: "primitive", shape: "box", size: [6, 6, 6], center: [80, 0, 3], mode: "new_body" }]),
  );

  const stl = Buffer.from(writeStl(exportMeshes(await getOcct(), box.state!))).toString("base64");

  return [
    sketch("sk1", { ref: "origin.XY" }, [...rect("l", 0, 0, 40, 20), ...circle("h", 30, 10, 3)]),
    { id: "ex1", op: "extrude", profile: { sketch: "sk1" }, extent: "blind", distance: 5, mode: "new_body" },
    {
      id: "fi1",
      op: "fillet",
      edges: { select: "edges", of: "ex1", where: { face: "ex1.end_cap" } },
      radius: 1,
    },
    {
      id: "pin",
      op: "primitive",
      shape: "cylinder",
      diameter: 4,
      height: 12,
      center: [50, 10, 6],
      mode: "new_body",
    },
    { id: "mi1", op: "mirror", plane: { ref: "origin.YZ" }, source: { bodies: ["ex1"] } },
    { id: "im1", op: "import", format: "stl", fileName: "cube.stl", data: stl },
  ];
}

describe("kept parts", () => {
  it("come back with the same faces, tags, sizes and answers", async () => {
    const oc = await getOcct();
    const session = await newSession();
    const built = session.rebuild(doc(await design()));
    expect(built.report.features.filter((f) => f.status !== "ok")).toEqual([]);

    const state = session.state!;
    const parts = keepParts(oc, state)!;
    expect(parts.map((p) => p.id)).toEqual([...state.bodies.keys()]);
    expect(parts.every((p) => p.shape && p.shape.length > 100 && p.key.length > 5)).toBe(true);
    // The mesh part keeps the file's triangles.
    expect(parts.find((p) => p.id === "im1")).toMatchObject({ sourceFeature: "im1" });
    expect(parts.find((p) => p.id === "im1")!.sourceMesh).toHaveLength(12 * 9);

    const back = partsState(oc, parts);
    expect([...back.bodies.keys()]).toEqual([...state.bodies.keys()]);

    for (const [id, body] of state.bodies) {
      const again = back.bodies.get(id)!;
      expect(again.faceTags).toEqual(body.faceTags);
      expect(again.edges).toHaveLength(body.edges.length);
      expect(again.facePoints).toEqual(body.facePoints);
      expect(again.sourceMesh).toEqual(body.sourceMesh);
    }

    // The same questions get the same answers: a face's size, the gap between two parts.
    const top = state.bodies.get("ex1")!.faceTags.findIndex((t) => t.includes("ex1.end_cap"));
    const pick = { bodyId: "ex1", kind: "face" as const, index: top };
    expect(measure(oc, back, pick).rows).toEqual(measure(oc, state, pick).rows);

    const gap = (s: typeof state) =>
      clearances(oc, s, ["pin"], {}, 20).find((c) => [c.a, c.b].sort().join() === "ex1,pin")!.distance;
    expect(gap(back)).toBeCloseTo(gap(state), 9);
    expect(gap(back)).toBeCloseTo(8, 6);

    // A session that takes them answers with their sizes, and builds the design again when asked.
    const other = await newSession();
    other.adopt(back);
    expect(other.state).toBe(back);
    expect(other.bodyProps().map((b) => [b.id, +b.volume.toFixed(6)])).toEqual(
      built.report.bodies.map((b) => [b.id, +b.volume.toFixed(6)]),
    );
    expect(other.rebuild(doc(await design())).report.bodies).toHaveLength(built.report.bodies.length);
    other.dispose();
  });

  it("leaves out the bytes of parts the page has, and names the same part the same", async () => {
    const oc = await getOcct();
    const session = await newSession();
    session.rebuild(doc(await design()));

    const first = keepParts(oc, session.state!)!;
    const have = new Set(first.filter((p) => p.id !== "pin").map((p) => p.key));
    const second = keepParts(oc, session.state!, have)!;

    expect(second.map((p) => p.key)).toEqual(first.map((p) => p.key));
    expect(second.filter((p) => p.shape).map((p) => p.id)).toEqual(["pin"]);

    // Read again in another kernel session, a part has the name it was kept under.
    const back = partsState(oc, first);
    expect(keepParts(oc, back, new Set(first.map((p) => p.key)))!.every((p) => !p.shape)).toBe(true);
    back.arena.dispose();
  });

  it("says no for a design with height pictures, and for parts that do not fit their tags", async () => {
    const oc = await getOcct();
    const session = await newSession();
    session.rebuild(doc(await design()));

    const state = session.state!;
    expect(keepParts(oc, { ...state, textures: new Map([["li1", {} as never]]) })).toBeNull();

    const parts = keepParts(oc, state)!;
    const wrong: KeptPart[] = [{ ...parts[0]!, faceTags: parts[0]!.faceTags.slice(1) }];
    expect(() => partsState(oc, wrong)).toThrow(/came back with other faces/);
    expect(() => partsState(oc, [{ ...parts[0]!, shape: undefined }])).toThrow(/without its shape/);
    expect(() => partsState(oc, [{ ...parts[0]!, shape: new Uint8Array([1, 2, 3]) }])).toThrow();
  });
});
