import { emptyDocument, type MeercadDocument } from "@meercad/schema";
import type { RebuildOutput } from "@meercad/kernel/client";
import { beforeAll, describe, expect, it } from "vitest";

/**
 * Opening a big design took up to minutes (every feature again, then meshing every part). The last
 * result is kept per project on the device and shown at once when the same document opens again.
 */

/** Just enough IndexedDB for openCache: stores of values by key, requests that answer on the next tick. */
function fakeIndexedDb() {
  const stores = new Map<string, Map<string, unknown>>();

  const request = <T>(fn: () => T) => {
    const req: { result?: T; error?: unknown; onsuccess?: () => void; onerror?: () => void } = {};
    queueMicrotask(() => {
      try {
        req.result = fn();
        req.onsuccess?.();
      } catch (e) {
        req.error = e;
        req.onerror?.();
      }
    });

    return req;
  };

  const db = {
    createObjectStore: (name: string) => stores.set(name, new Map()),
    transaction: (names: string | string[]) => {
      const tx: {
        oncomplete?: () => void;
        onerror?: () => void;
        onabort?: () => void;
        objectStore: (n: string) => unknown;
      } = {
        objectStore: (n: string) => {
          const s = stores.get(n)!;

          return {
            get: (k: string) => request(() => structuredClone(s.get(k))),
            put: (v: unknown, k: string) => request(() => s.set(k, structuredClone(v))),
            delete: (k: string) => request(() => s.delete(k)),
            getAll: () => request(() => [...s.values()]),
            getAllKeys: () => request(() => [...s.keys()]),
          };
        },
      };
      void names;
      setTimeout(() => tx.oncomplete?.(), 0);

      return tx;
    },
  };

  return {
    stores,
    open: () => {
      const req: { result?: unknown; onupgradeneeded?: () => void; onsuccess?: () => void } = {};
      queueMicrotask(() => {
        req.result = db;
        req.onupgradeneeded?.();
        req.onsuccess?.();
      });

      return req;
    },
  };
}

const fake = fakeIndexedDb();
let cache: typeof import("../apps/web/src/lib/openCache");
beforeAll(async () => {
  (globalThis as unknown as { indexedDB: unknown }).indexedDB = fake;
  cache = await import("../apps/web/src/lib/openCache");
});

const opts = { build: "/assets/kernel.worker-abc123.js", coarse: 1, textures: true };

function output(triangles: number): RebuildOutput {
  const mesh = {
    bodyId: "ex1",
    positions: new Float32Array(triangles * 9),
    normals: new Float32Array(triangles * 9),
    indices: new Uint32Array(triangles * 3),
    faceRanges: new Int32Array([0, triangles * 3, 0]),
    edgeLines: new Float32Array(),
    edgeRanges: new Int32Array(),
    faceTags: [["ex1.side"]],
    edgeFaces: [],
  };

  return { report: { bodies: [] } as unknown as RebuildOutput["report"], meshes: [mesh], references: [] };
}

describe("kept results for opening", () => {
  const doc: MeercadDocument = emptyDocument();
  const changed: MeercadDocument = { ...doc, params: { width: "60 mm" } };

  it("tells documents, mesh settings and kernel builds apart", () => {
    const key = cache.outputKey(doc, opts);
    expect(cache.outputKey(structuredClone(doc), opts)).toBe(key);
    expect(cache.outputKey(changed, opts)).not.toBe(key);
    expect(cache.outputKey(doc, { ...opts, coarse: 2 })).not.toBe(key);
    expect(cache.outputKey(doc, { ...opts, textures: false })).not.toBe(key);

    // Saved versions build nothing: with or without them the same result is found again.
    const withVersion = {
      ...doc,
      versions: [{ name: "v1", at: 1, state: { params: {}, features: [], rollback: null } }],
    };
    expect(cache.outputKey(withVersion as MeercadDocument, opts)).toBe(key);
    expect(cache.outputKey(doc, { ...opts, build: "/assets/kernel.worker-def456.js" })).not.toBe(key);
    expect(cache.hashText("a")).not.toBe(cache.hashText("b"));
  });

  it("gives back a result only for the document it was made from", async () => {
    const out = output(10);
    await cache.writeOutput("Box.meercad", cache.outputKey(doc, opts), out);

    const back = await cache.readOutput("Box.meercad", cache.outputKey(doc, opts));
    expect(back?.meshes[0]!.indices.length).toBe(30);
    expect(back?.meshes[0]!.faceTags).toEqual([["ex1.side"]]);
    expect(await cache.readOutput("Box.meercad", cache.outputKey(changed, opts))).toBeNull();
    expect(await cache.readOutput("Other.meercad", cache.outputKey(doc, opts))).toBeNull();
  });

  it("forgets a deleted project", async () => {
    await cache.writeOutput("Gone.meercad", cache.outputKey(doc, opts), output(5));
    await cache.dropOutput("Gone.meercad");
    expect(await cache.readOutput("Gone.meercad", cache.outputKey(doc, opts))).toBeNull();
  });

  it("drops the least recently used results beyond its budget", async () => {
    // Three results of 300 kB in a budget of 768 kB (768 MB on a Mac): the oldest goes.
    cache.setBudget(768 * 1024);

    const big = (n: number) => output(Math.round((300 * 1024) / 84) + n);
    await cache.writeOutput("A.meercad", cache.outputKey(doc, opts), big(1));
    await new Promise((r) => setTimeout(r, 5));
    await cache.writeOutput("B.meercad", cache.outputKey(doc, opts), big(2));
    await new Promise((r) => setTimeout(r, 5));
    await cache.writeOutput("C.meercad", cache.outputKey(doc, opts), big(3));
    expect(fake.stores.get("outputs")!.has("A.meercad")).toBe(false);
    expect(fake.stores.get("outputs")!.has("B.meercad")).toBe(true);
    expect(fake.stores.get("outputs")!.has("C.meercad")).toBe(true);
    // A result too large for half the budget is not kept at all.
    await cache.writeOutput(
      "Huge.meercad",
      cache.outputKey(doc, opts),
      output(Math.round((400 * 1024) / 84)),
    );
    expect(fake.stores.get("outputs")!.has("Huge.meercad")).toBe(false);
  });
});

describe("kept parts for opening", () => {
  const doc: MeercadDocument = { ...emptyDocument(), params: { parts: "1 mm" } };
  const key = () => cache.outputKey(doc, opts);
  const shape = (n: number, fill: number) => new Uint8Array(n).fill(fill);
  const part = (id: string, k: string, bytes?: Uint8Array) => ({
    id,
    key: k,
    faceTags: [[`${id}.side`]],
    ...(bytes ? { shape: bytes } : {}),
  });

  it("gives the parts back as they were kept, packed in between", async () => {
    cache.setBudget(768 * 1024 * 1024);
    await cache.writeOutput("P.meercad", key(), output(4));

    const asked: string[][] = [];
    await cache.writeParts("P.meercad", key(), async (have) => {
      asked.push(have);

      return [part("a", "ka", shape(5000, 7)), { ...part("b", "kb", shape(300, 9)), sourceFeature: "im1" }];
    });
    expect(asked).toEqual([[]]);
    // 5000 equal bytes pack to next to nothing.
    expect((fake.stores.get("parts")!.get("P.meercad|ka") as Uint8Array).length).toBeLessThan(200);

    const back = (await cache.readParts("P.meercad", key()))!;
    expect(back.map((p) => [p.id, p.key, p.shape!.length, p.shape![0]])).toEqual([
      ["a", "ka", 5000, 7],
      ["b", "kb", 300, 9],
    ]);
    expect(back[1]).toMatchObject({ sourceFeature: "im1", faceTags: [["b.side"]] });
    expect(back[0]).not.toHaveProperty("bytes");

    // Not for another design, nor for another project.
    expect(await cache.readParts("P.meercad", cache.outputKey(emptyDocument(), opts))).toBeNull();
    expect(await cache.readParts("Q.meercad", key())).toBeNull();
  });

  it("after a change writes only the changed parts and removes those that are gone", async () => {
    const next: MeercadDocument = { ...doc, params: { parts: "2 mm" } };
    const nextKey = cache.outputKey(next, opts);
    await cache.writeOutput("P.meercad", nextKey, output(5));

    const asked: string[][] = [];
    await cache.writeParts("P.meercad", nextKey, async (have) => {
      asked.push(have);

      // "a" is as it was (no bytes), "b" is gone, "c" is new.
      return [part("a", "ka"), part("c", "kc", shape(100, 3))];
    });
    expect(asked).toEqual([["ka", "kb"]]);
    expect([...fake.stores.get("parts")!.keys()].filter((k) => k.startsWith("P.meercad|")).sort()).toEqual([
      "P.meercad|ka",
      "P.meercad|kc",
    ]);

    const back = (await cache.readParts("P.meercad", nextKey))!;
    expect(back.map((p) => [p.id, p.shape!.length])).toEqual([
      ["a", 5000],
      ["c", 100],
    ]);
    // The same design again asks the kernel for nothing.
    await cache.writeParts("P.meercad", nextKey, async () => {
      throw new Error("not asked");
    });
    expect((fake.stores.get("meta")!.get("P.meercad") as { parts: number }).parts).toBeGreaterThan(0);
  });

  it("keeps nothing when the kernel has nothing to keep, a part lacks its bytes, or no result is kept", async () => {
    const other: MeercadDocument = { ...doc, params: { parts: "3 mm" } };
    const otherKey = cache.outputKey(other, opts);
    await cache.writeOutput("N.meercad", otherKey, output(3));
    await cache.writeParts("N.meercad", otherKey, async () => null);
    expect(await cache.readParts("N.meercad", otherKey)).toBeNull();
    await cache.writeParts("N.meercad", otherKey, async () => [part("x", "kx")]);
    expect(await cache.readParts("N.meercad", otherKey)).toBeNull();

    // Parts only go with a result written in this window for the same design.
    let asked = false;
    await cache.writeParts("Never.meercad", otherKey, async () => ((asked = true), null));
    expect(asked).toBe(false);
  });

  it("is not found when a part's bytes are missing, and goes with its project", async () => {
    const k = cache.outputKey({ ...doc, params: { parts: "2 mm" } }, opts);
    expect(await cache.readParts("P.meercad", k)).not.toBeNull();
    fake.stores.get("parts")!.delete("P.meercad|kc");
    expect(await cache.readParts("P.meercad", k)).toBeNull();

    await cache.dropOutput("P.meercad");
    expect(fake.stores.get("designs")!.has("P.meercad")).toBe(false);
    expect([...fake.stores.get("parts")!.keys()].some((x) => x.startsWith("P.meercad|"))).toBe(false);
  });

  it("makes room together with the results: an old project's parts go with it", async () => {
    cache.setBudget(100 * 1024);

    const k = key();
    await cache.writeOutput("Old.meercad", k, output(100));

    // Random bytes do not pack: 40 kB of parts.
    const noise = new Uint8Array(40 * 1024);
    for (let at = 0; at < noise.length; at += 32768) crypto.getRandomValues(noise.subarray(at, at + 32768));

    await cache.writeParts("Old.meercad", k, async () => [part("a", "ka", noise)]);
    expect(await cache.readParts("Old.meercad", k)).not.toBeNull();
    await new Promise((r) => setTimeout(r, 5));
    await cache.writeOutput("New.meercad", k, output(Math.round((45 * 1024) / 84)));
    await new Promise((r) => setTimeout(r, 5));
    await cache.writeOutput("Newer.meercad", k, output(Math.round((45 * 1024) / 84)));
    expect(fake.stores.get("outputs")!.has("Old.meercad")).toBe(false);
    expect(await cache.readParts("Old.meercad", k)).toBeNull();
    expect([...fake.stores.get("parts")!.keys()].some((x) => x.startsWith("Old.meercad|"))).toBe(false);

    // Parts too large for half the budget are not kept (random bytes do not pack).
    const large = new Uint8Array(80 * 1024);
    for (let at = 0; at < large.length; at += 32768) crypto.getRandomValues(large.subarray(at, at + 32768));

    await cache.writeParts("Newer.meercad", k, async () => [part("a", "kbig", large)]);
    expect(await cache.readParts("Newer.meercad", k)).toBeNull();
  });
});
