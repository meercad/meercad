import { describe, expect, it } from "vitest";
import type { MeercadDocument } from "@meercad/schema";
import { cloneJson, deepFreeze, frozenInTests } from "./clone.js";
import { DocumentStore } from "./store.js";

describe("cloneJson", () => {
  it("copies objects and arrays all the way down", () => {
    const original = { a: [1, { b: "x", c: [true, null] }], d: { e: 2.5 }, f: undefined };
    const copy = cloneJson(original);

    expect(copy).toEqual(original);
    expect("f" in copy).toBe(true);
    expect(copy).not.toBe(original);
    expect(copy.a).not.toBe(original.a);
    expect(copy.a[1]).not.toBe(original.a[1]);
    expect((copy.a[1] as { c: unknown[] }).c).not.toBe((original.a[1] as { c: unknown[] }).c);
    expect(copy.d).not.toBe(original.d);

    (copy.a[1] as { b: string }).b = "y";
    copy.d.e = 3;
    expect(original).toEqual({ a: [1, { b: "x", c: [true, null] }], d: { e: 2.5 }, f: undefined });
  });

  it("hands plain values back as they are", () => {
    expect(cloneJson(3)).toBe(3);
    expect(cloneJson("text")).toBe("text");
    expect(cloneJson(null)).toBeNull();
    expect(cloneJson(undefined)).toBeUndefined();
    expect(cloneJson(false)).toBe(false);
  });
});

describe("a design with a large imported file", () => {
  const megabytes = () => (process.memoryUsage().heapUsed + process.memoryUsage().external) / 1e6;

  it("does not hold the file once more with every step and every version", () => {
    // 20 MB of file contents; with a copy per step the 60 steps below came to 1.8 GB.
    const data = Buffer.alloc(20_000_000, "A").toString("latin1");
    const doc: MeercadDocument = {
      format: "meercad/1",
      params: {},
      rollback: null,
      features: [{ id: "im1", op: "import", format: "stl", fileName: "a.stl", data, suppressed: true }],
    };
    const store = new DocumentStore(doc);
    const before = megabytes();

    for (let i = 0; i < 30; i++) store.apply({ type: "set_param", name: "a", expr: i });

    store.apply({ type: "save_version", name: "v1" });
    for (let i = 0; i < 30; i++) store.apply({ type: "set_param", name: "a", expr: i });

    store.apply({ type: "restore_version", name: "v1" });

    expect(megabytes() - before).toBeLessThan(200);
    expect(store.doc.features[0]).toMatchObject({ id: "im1", data });
    expect(Object.values(store.doc.blobs ?? {})).toEqual([data]);

    // Undo still finds every step as it was.
    for (let i = 0; i < 32; i++) store.undo();

    expect(store.doc.params).toEqual({ a: 29 });
    expect(store.doc.versions).toBeUndefined();
  });
});

describe("documents share what a change leaves alone", () => {
  /** A design of `steps` boxes with `versions` saved versions of it. */
  function big(steps: number, versions: number): DocumentStore {
    const features = Array.from({ length: steps }, (_, i) => ({
      id: `b${i}`,
      op: "primitive" as const,
      shape: "box" as const,
      size: [10, 10, 10] as [number, number, number],
      center: [i * 20, 0, 0] as [number, number, number],
      mode: "new_body" as const,
    }));
    const store = new DocumentStore({ format: "meercad/1", params: {}, rollback: null, features });
    for (let v = 0; v < versions; v++) store.apply({ type: "save_version", name: `v${v}` });

    return store;
  }

  it("keeps the steps, the versions and the mechanism of the document before", () => {
    const store = big(50, 3);
    store.apply({
      type: "set_joint",
      joint: { id: "j1", type: "fixed", a: "b1", b: "b0", anchor: { axis: { ref: "origin.Z" } } },
    });

    const before = store.doc;
    const after = store.apply({ type: "edit_feature", id: "b7", patch: { size: [1, 2, 3] } });

    expect(after.features[7]).not.toBe(before.features[7]);
    expect(after.features[6]).toBe(before.features[6]);
    expect(after.versions).toBe(before.versions);
    expect(after.mechanism).toBe(before.mechanism);
    expect(before.features[7]).toMatchObject({ size: [10, 10, 10] });

    // What an op changes in place is its own copy.
    const moved = store.apply({
      type: "set_joint",
      joint: { id: "j1", type: "fixed", a: "b2", b: "b0", anchor: { axis: { ref: "origin.Z" } } },
    });
    expect(moved.mechanism).not.toBe(after.mechanism);
    expect(after.mechanism!.joints[0]!.a).toBe("b1");

    // A version saved now holds the very steps of the design, and renaming it leaves the old list alone.
    const saved = store.apply({ type: "save_version", name: "now" });
    expect(saved.versions!.at(-1)!.state.features[6]).toBe(saved.features[6]);

    const renamed = store.apply({ type: "rename_version", name: "now", to: "then" });
    expect(saved.versions!.at(-1)!.name).toBe("now");
    expect(renamed.versions!.at(-1)!.name).toBe("then");
    expect(renamed.versions![0]).toBe(saved.versions![0]);

    store.undo();
    store.undo();
    store.undo();
    expect(store.doc).toBe(after);
  });

  it("a restored version shares its steps with the version", () => {
    const store = big(20, 1);
    store.apply({ type: "delete_feature", id: "b19" });

    const back = store.apply({ type: "restore_version", name: "v0" });
    expect(back.features).toHaveLength(20);
    expect(back.features[3]).toBe(back.versions![0]!.state.features[3]);
  });

  it("2000 steps and 90 versions: a hundred changes take a few megabytes, not 65 each", () => {
    const store = big(2000, 90);
    const megabytes = () => process.memoryUsage().heapUsed / 1e6;
    const before = megabytes();
    const started = performance.now();

    for (let i = 0; i < 100; i++) store.apply({ type: "set_param", name: "a", expr: i });

    expect(megabytes() - before).toBeLessThan(150);
    expect(performance.now() - started).toBeLessThan(5000);
  });

  it("under test a document cannot be changed in place", () => {
    const store = big(3, 1);

    expect(Object.isFrozen(store.doc.features[0])).toBe(true);
    expect(() => {
      (store.doc.features as unknown[]).push({});
    }).toThrow(TypeError);
    expect(deepFreeze(5)).toBe(5);
    expect(deepFreeze(null)).toBeNull();

    const loose = { a: [{ b: 1 }] };
    expect(frozenInTests(loose)).toBe(loose);
    expect(Object.isFrozen(loose.a[0])).toBe(true);
  });
});
