import { describe, expect, it } from "vitest";
import { KernelClient } from "./client.js";
import { crashOf, occtErrorMessage, type OC } from "./occt.js";
import type { WorkerRequest, WorkerResponse } from "./protocol.js";

/** A stand-in worker: `answer` decides the reply to each request. */
class FakeWorker {
  sent: WorkerRequest[] = [];
  terminated = false;
  private fn: ((e: MessageEvent<WorkerResponse>) => void) | null = null;
  constructor(private readonly answer: (req: WorkerRequest) => WorkerResponse) {}
  addEventListener(_: "message", fn: (e: MessageEvent<WorkerResponse>) => void) {
    this.fn = fn;
  }

  postMessage(req: WorkerRequest) {
    this.sent.push(req);
    queueMicrotask(() => this.fn?.({ data: this.answer(req) } as MessageEvent<WorkerResponse>));
  }

  terminate() {
    this.terminated = true;
  }
}

const doc = (n: number) => ({ format: "meercad/1", params: {}, features: [], name: `d${n}` }) as never;
const rebuilt = (seq: number): WorkerResponse => ({
  type: "rebuilt",
  seq,
  report: { bodies: [], features: [] } as never,
  meshes: [],
  references: [],
});

describe("kernel client", () => {
  it("replaces a broken worker and sends the open request to the new one", async () => {
    const broken = new FakeWorker((req) => ({
      type: "crashed",
      seq: req.seq,
      message: "memory access out of bounds",
      threads: true,
    }));
    const fresh = new FakeWorker((req) => rebuilt(req.seq));
    const asked: boolean[] = [];
    const client = new KernelClient(
      broken as unknown as Worker,
      (c) => (asked.push(c.threads), fresh as unknown as Worker),
    );
    await client.rebuild(doc(1));
    expect(broken.terminated).toBe(true);
    expect(asked).toEqual([true]);
    expect(fresh.sent.map((r) => r.type)).toEqual(["rebuild"]);
  });

  it("gives the new worker the last model before an export", async () => {
    let crash = false;
    const first = new FakeWorker((req) =>
      req.type === "rebuild"
        ? rebuilt(req.seq)
        : crash
          ? { type: "crashed", seq: req.seq, message: "null function", threads: true }
          : rebuilt(req.seq),
    );
    const fresh = new FakeWorker((req) =>
      req.type === "rebuild"
        ? rebuilt(req.seq)
        : { type: "exported", seq: req.seq, data: new Uint8Array([1]) },
    );
    const client = new KernelClient(first as unknown as Worker, () => fresh as unknown as Worker);
    await client.rebuild(doc(1));
    crash = true;
    expect(await client.exportStep()).toEqual(new Uint8Array([1]));
    expect(fresh.sent.map((r) => r.type)).toEqual(["rebuild", "export_step"]);
  });

  it("fails a request that breaks the new worker too", async () => {
    const crashing = () =>
      new FakeWorker((req) => ({
        type: "crashed",
        seq: req.seq,
        message: "memory access out of bounds",
        threads: false,
      }));
    const client = new KernelClient(crashing() as unknown as Worker, crashing as unknown as () => Worker);
    await expect(client.rebuild(doc(1))).rejects.toThrow(
      "the geometry kernel broke: memory access out of bounds",
    );
  });

  it("puts back the meshes the worker names as kept, and asks for all when it cannot", async () => {
    const mesh = (bodyId: string) => ({ bodyId, positions: new Float32Array(3) }) as never;
    const a = mesh("a");
    const b2 = mesh("b");
    const replies: ((seq: number) => WorkerResponse)[] = [
      (seq) => ({ ...rebuilt(seq), meshes: [a, mesh("b")] }) as WorkerResponse,
      (seq) => ({ ...rebuilt(seq), meshes: [{ bodyId: "a", kept: true }, b2] }) as WorkerResponse,
      (seq) => ({ ...rebuilt(seq), meshes: [{ bodyId: "x", kept: true }] }) as WorkerResponse,
      (seq) => ({ ...rebuilt(seq), meshes: [a] }) as WorkerResponse,
    ];
    const worker = new FakeWorker((req) => replies.shift()!(req.seq));
    const client = new KernelClient(worker as unknown as Worker);
    await client.rebuild(doc(1));

    const second = await client.rebuild(doc(2));
    // The same object as before, so the view keeps its geometry.
    expect(second.meshes[0]).toBe(a);
    expect(second.meshes[1]).toBe(b2);
    await expect(client.rebuild(doc(3))).rejects.toThrow("out of step");
    await client.rebuild(doc(4));
    expect(worker.sent.map((r) => r.type === "rebuild" && r.fresh === true)).toEqual([
      false,
      false,
      false,
      true,
    ]);
  });

  describe("a design opened from its kept parts", () => {
    const mesh = (bodyId: string) =>
      ({
        bodyId,
        positions: new Float32Array(3),
        indices: new Uint32Array(3),
        faceRanges: new Int32Array(3),
        edgeLines: new Float32Array(6),
      }) as never;
    const keptOutput = () => ({
      report: { bodies: [], features: [] } as never,
      meshes: [mesh("a")],
      references: [],
    });
    const part = { id: "a", key: "k1", shape: new Uint8Array([1, 2, 3]), faceTags: [["a.f"]] };
    /** Answers adopt, keep and measure at once; a rebuild when `build` lets it. */
    const answering = (build: () => WorkerResponse | null = () => null) =>
      new FakeWorker((req) =>
        req.type === "adopt"
          ? { type: "adopted", seq: req.seq }
          : req.type === "keep"
            ? { type: "kept", seq: req.seq, parts: [{ ...part, shape: undefined }] as never }
            : req.type === "measure"
              ? { type: "measured", seq: req.seq, result: { kind: "face" } as never }
              : { ...(build() ?? { ...rebuilt(req.seq), meshes: [mesh("a")] }), seq: req.seq },
      );
    const tick = () => new Promise((r) => setTimeout(r, 0));

    it("answers the same design from what was kept and builds it in a second kernel", async () => {
      const main = answering();
      // The second kernel sends the part's mesh in full once, then names it as kept.
      let builds = 0;
      const second = answering(() =>
        builds++ ? ({ ...rebuilt(0), meshes: [{ bodyId: "a", kept: true }] } as WorkerResponse) : null,
      );
      const client = new KernelClient(main as unknown as Worker, undefined, {
        worker: () => second as unknown as Worker,
      });
      const output = keptOutput();
      expect(client.canAdopt).toBe(true);
      client.adoptWhen(Promise.resolve({ doc: doc(1), parts: [part], output }));

      await client.rebuild(doc(1));
      expect(main.sent.map((r) => r.type)).toEqual(["adopt"]);
      // The second kernel builds the design from scratch and has taken over by now.
      expect(second.sent[0]).toMatchObject({ type: "rebuild", fresh: true });
      await tick();
      expect(client.answeringFromKept).toBe(false);
      expect(main.terminated).toBe(true);
      expect(client.renewed).toBe(1);

      // The part meshed the same keeps the object the view shows.
      second.sent.length = 0;

      const next = await client.rebuild(doc(2));
      expect(next.meshes[0]).toBe(output.meshes[0]);
      expect(second.sent.map((r) => r.type)).toEqual(["rebuild"]);
    });

    it("lets questions through at once and makes a change wait for the built design", async () => {
      const main = answering();
      let fn: ((e: MessageEvent<WorkerResponse>) => void) | null = null;
      const slow = {
        sent: [] as WorkerRequest[],
        addEventListener: (_: "message", f: (e: MessageEvent<WorkerResponse>) => void) => (fn = f),
        postMessage(req: WorkerRequest) {
          this.sent.push(req);
        },
        terminate: () => undefined,
      };
      const client = new KernelClient(main as unknown as Worker, undefined, {
        worker: () => slow as unknown as Worker,
      });
      const output = keptOutput();
      client.adoptWhen(Promise.resolve({ doc: doc(1), parts: [part], output }));
      // The very result that was kept, without a rebuild in the kernel that read the parts.
      expect(await client.rebuild(doc(1))).toBe(output);
      expect(await client.rebuild(doc(1))).toBe(output);
      expect(client.answeringFromKept).toBe(true);

      // Measuring works on the kept parts.
      await client.measure({ kind: "face", bodyId: "a", index: 0 });
      // Nothing to keep anew while the kernel only holds what was kept.
      expect(await client.keep()).toBeNull();

      let changed = false;
      const change = client.rebuild(doc(2)).then(() => (changed = true));
      const preview = client.sandbox(doc(3)).catch(() => undefined);
      await tick();
      expect(changed).toBe(false);
      expect(main.sent.map((r) => r.type)).toEqual(["adopt", "measure"]);

      // The second kernel is done: it takes over, and the change goes to it.
      slow.postMessage = function (req: WorkerRequest) {
        this.sent.push(req);
        queueMicrotask(() => fn!({ data: { ...rebuilt(req.seq), meshes: [mesh("a")] } } as never));
      };

      fn!({ data: { ...rebuilt(-1), meshes: [mesh("a")], report: { kernelMemory: 5 } } } as never);
      await change;
      await preview;
      expect(changed).toBe(true);
      expect(slow.sent.map((r) => r.type)).toEqual(["rebuild", "rebuild", "sandbox"]);
    });

    it("builds as before without kept parts, without a second kernel, or when the parts cannot be read", async () => {
      const plain = answering();
      const a = new KernelClient(plain as unknown as Worker, undefined, {
        worker: () => answering() as never,
      });
      a.adoptWhen(Promise.resolve(null));
      await a.rebuild(doc(1));
      expect(plain.sent.map((r) => r.type)).toEqual(["rebuild"]);

      const single = answering();
      const b = new KernelClient(single as unknown as Worker);
      expect(b.canAdopt).toBe(false);
      b.adoptWhen(Promise.resolve({ doc: doc(1), parts: [part], output: keptOutput() }));
      await b.rebuild(doc(1));
      expect(single.sent.map((r) => r.type)).toEqual(["rebuild"]);

      const unreadable = new FakeWorker((req) =>
        req.type === "adopt" ? { type: "failed", seq: req.seq, message: "cannot be read" } : rebuilt(req.seq),
      );
      const c = new KernelClient(unreadable as unknown as Worker, undefined, {
        worker: () => answering() as never,
      });
      c.adoptWhen(Promise.resolve({ doc: doc(1), parts: [part], output: keptOutput() }));
      await c.rebuild(doc(1));
      expect(unreadable.sent.map((r) => r.type)).toEqual(["adopt", "rebuild"]);
      expect(c.answeringFromKept).toBe(false);

      // A look-up that fails is no kept design either.
      const d = new KernelClient(answering() as never, undefined, { worker: () => answering() as never });
      d.adoptWhen(Promise.reject(new Error("storage gone")));
      await d.rebuild(doc(1));
      expect(d.answeringFromKept).toBe(false);
    });

    it("goes on in the kernel with the kept parts when the second one breaks", async () => {
      const main = answering();
      const breaking = new FakeWorker((req) => ({
        type: "crashed",
        seq: req.seq,
        message: "oom",
        threads: true,
      }));
      const client = new KernelClient(main as unknown as Worker, undefined, {
        worker: () => breaking as unknown as Worker,
      });
      client.adoptWhen(Promise.resolve({ doc: doc(1), parts: [part], output: keptOutput() }));
      await client.rebuild(doc(1));
      await tick();
      expect(client.answeringFromKept).toBe(false);
      await client.rebuild(doc(2));
      // Both rebuilds went to the kernel that had read the parts.
      expect(main.sent.map((r) => r.type)).toEqual(["adopt", "rebuild", "rebuild"]);
      // After that the parts can be kept again.
      expect(await client.keep(["k1"])).toEqual([{ ...part, shape: undefined }]);
    });

    it("a second design opened meanwhile is looked up on its own", async () => {
      const main = answering();
      const client = new KernelClient(main as unknown as Worker, undefined, {
        worker: () => answering() as unknown as Worker,
      });
      let found: (v: null) => void = () => undefined;
      client.adoptWhen(new Promise((r) => (found = r)));
      client.adoptWhen(Promise.resolve(null));
      found(null);
      await client.rebuild(doc(7));
      expect(main.sent.map((r) => r.type)).toEqual(["rebuild"]);
    });
  });

  it("remembers that OCCT hit a WebAssembly runtime error", () => {
    const oc = {} as OC;
    expect(crashOf(oc)).toBeUndefined();
    expect(occtErrorMessage(oc, new Error("Standard_Failure"))).toBe("Standard_Failure");
    expect(crashOf(oc)).toBeUndefined();
    occtErrorMessage(oc, new WebAssembly.RuntimeError("memory access out of bounds"));
    expect(crashOf(oc)).toBe("memory access out of bounds");
  });

  describe("a fresh kernel before the running one is full", () => {
    const GB = 2 ** 30;
    const mesh = (bodyId: string, x = 1) =>
      ({
        bodyId,
        positions: new Float32Array([x, 2, 3]),
        indices: new Uint32Array([0]),
        faceRanges: new Int32Array(0),
        edgeLines: new Float32Array(0),
      }) as never;
    const built = (seq: number, kernelMemory: number, meshes: unknown[] = []): WorkerResponse => ({
      type: "rebuilt",
      seq,
      report: { bodies: [], features: [], kernelMemory } as never,
      meshes: meshes as never,
      references: [],
    });
    const settle = () => new Promise((r) => setTimeout(r, 0));

    it("warms one up in the background and lets it take over between two requests", async () => {
      const memory = [1 * GB, 2 * GB, 3 * GB];
      const a = mesh("a");

      // Each worker sends the mesh with its first rebuild and names it as kept after that.
      const sending = (first: unknown) => {
        let n = 0;

        return () => (n++ ? [{ bodyId: "a", kept: true }] : [first]);
      };

      const fromOld = sending(a),
        fromFresh = sending(mesh("a"));
      const old = new FakeWorker((req) => built(req.seq, memory.shift()!, fromOld()));
      const fresh = new FakeWorker((req) =>
        req.type === "rebuild"
          ? built(req.seq, 1 * GB, fromFresh())
          : { type: "exported", seq: req.seq, data: new Uint8Array([7]) },
      );
      let started = 0;
      const client = new KernelClient(old as unknown as Worker, undefined, {
        worker: () => (started++, fresh as unknown as Worker),
      });
      await client.rebuild(doc(1));
      await client.rebuild(doc(2));
      // 2 GB: not far enough yet.
      expect(started).toBe(0);

      const third = await client.rebuild(doc(3));
      await settle();
      expect(started).toBe(1);
      // The fresh kernel was given the design as it is now, asked for every mesh, and has taken over.
      expect(fresh.sent[0]).toMatchObject({ type: "rebuild", fresh: true, doc: { name: "d3" } });
      expect(old.terminated).toBe(true);
      expect(await client.exportStep()).toEqual(new Uint8Array([7]));

      // A mesh that came out the same stays the object the page already has.
      const next = await client.rebuild(doc(4));
      expect(next.meshes[0]).toBe(third.meshes[0]);
      expect(third.meshes[0]).toBe(a);
    });

    it("goes on in the running kernel when the fresh one fails to warm up", async () => {
      const memory = [1 * GB, 2 * GB, 3 * GB];
      const old = new FakeWorker((req) => built(req.seq, memory.shift() ?? 3.1 * GB, []));
      const broken = new FakeWorker(
        (req) => ({ type: "crashed", seq: req.seq, message: "out of memory" }) as never,
      );
      let started = 0;
      const client = new KernelClient(old as unknown as Worker, undefined, {
        worker: () => (started++, broken as unknown as Worker),
      });

      expect(client.memoryUsed).toBe(0);
      await client.rebuild(doc(1));
      await client.rebuild(doc(2));
      await client.rebuild(doc(3));
      expect(client.memoryUsed).toBe(3 * GB);
      await settle();
      expect(started).toBe(1);
      // The fresh kernel is given up; the running one keeps the design.
      expect(broken.terminated).toBe(true);
      expect(old.terminated).toBe(false);

      await client.rebuild(doc(4));
      expect(old.sent.filter((req) => req.type === "rebuild")).toHaveLength(4);
      expect(client.renewed).toBe(0);
    });

    it("starts over in a fresh kernel when asked and the running one holds too much (iPad)", async () => {
      const old = new FakeWorker((req) =>
        req.type === "rebuild" ? built(req.seq, 1.5 * GB) : { type: "configured", seq: req.seq },
      );
      const fresh = new FakeWorker((req) =>
        req.type === "rebuild" ? built(req.seq, 0.2 * GB) : { type: "configured", seq: req.seq },
      );
      const client = new KernelClient(old as unknown as Worker);
      await client.configure(2);

      const make = () => fresh as unknown as Worker;
      // Nothing built yet: nothing to give back.
      expect(client.restartIfAbove(GB, make)).toBe(false);
      await client.rebuild(doc(1));
      expect(client.restartIfAbove(2 * GB, make)).toBe(false);
      expect(client.restartIfAbove(GB, make)).toBe(true);
      expect(old.terminated).toBe(true);
      // The fresh kernel meshes as the old one did, builds the next design from scratch and is small again.
      expect(fresh.sent[0]).toMatchObject({ type: "configure", meshCoarse: 2 });
      await client.rebuild(doc(2));
      expect(fresh.sent[1]).toMatchObject({ type: "rebuild", doc: { name: "d2" } });
      expect(client.restartIfAbove(GB, make)).toBe(false);
    });

    it("gives the fresh kernel a change made while it warmed up before it takes over", async () => {
      const old = new FakeWorker((req) => built(req.seq, 3 * GB));
      let release: (() => void) | null = null;
      const fresh = new (class extends FakeWorker {
        held = false;
        override postMessage(req: WorkerRequest) {
          // The first build takes a while: it answers only once released.
          if (this.held) return super.postMessage(req);

          this.held = true;
          release = () => super.postMessage(req);
        }
      })((req) => built(req.seq, 1 * GB));
      const client = new KernelClient(old as unknown as Worker, undefined, {
        worker: () => fresh as unknown as Worker,
        grown: 0,
      });
      await client.rebuild(doc(1));
      await settle();
      expect(release).not.toBeNull();
      // Work goes on in the running kernel meanwhile.
      await client.rebuild(doc(2));
      expect(old.terminated).toBe(false);
      release!();
      await settle();
      // It built design 1, the design is 2 by now: it builds that too, then takes over.
      expect(fresh.sent.map((r) => (r as unknown as { doc: { name: string } }).doc.name)).toEqual([
        "d1",
        "d2",
      ]);
      expect(old.terminated).toBe(true);
    });

    const props = (seq: number): WorkerResponse => ({ type: "props", seq, bodies: [] });
    const broke = (seq: number): WorkerResponse => ({
      type: "crashed",
      seq,
      message: "memory access out of bounds",
      threads: true,
    });

    it("goes back to a multi-threaded kernel once the request that broke one is answered", async () => {
      let crash = false;
      const threaded = new FakeWorker((req) =>
        crash && req.type !== "rebuild" ? broke(req.seq) : built(req.seq, GB),
      );
      const single = new FakeWorker((req) => (req.type === "rebuild" ? built(req.seq, GB) : props(req.seq)));
      const again = new FakeWorker((req) => (req.type === "rebuild" ? built(req.seq, GB) : props(req.seq)));
      const client = new KernelClient(threaded as unknown as Worker, () => single as unknown as Worker, {
        worker: () => again as unknown as Worker,
      });
      await client.rebuild(doc(1));
      crash = true;
      // The request that broke the multi-threaded kernel is answered by the single-threaded one …
      await client.bodyProps();
      expect(single.sent.map((r) => r.type)).toEqual(["rebuild", "props"]);
      await settle();
      // … then a multi-threaded one builds the design in the background and takes over.
      expect(again.sent.map((r) => r.type)).toEqual(["rebuild"]);
      expect(single.terminated).toBe(true);
      expect(client.renewed).toBe(1);
      await client.bodyProps();
      expect(again.sent.map((r) => r.type)).toEqual(["rebuild", "props"]);
    });

    it("keeps the single-threaded kernel when a multi-threaded one breaks on the design again", async () => {
      // Builds the design once, breaks on anything after (also on the design itself when it starts fresh).
      const breaking = () =>
        new FakeWorker((req) =>
          req.type === "rebuild" && !(req as { fresh?: boolean }).fresh ? built(req.seq, GB) : broke(req.seq),
        );
      const single = new FakeWorker((req) => (req.type === "rebuild" ? built(req.seq, GB) : props(req.seq)));
      const threaded: FakeWorker[] = [];
      const client = new KernelClient(breaking() as unknown as Worker, () => single as unknown as Worker, {
        worker: () => {
          const w = breaking();
          threaded.push(w);

          return w as unknown as Worker;
        },
      });
      await client.rebuild(doc(1));
      await client.bodyProps();
      await settle();
      expect(threaded.length).toBe(1);
      expect(threaded[0]!.terminated).toBe(true);
      // Work goes on in the single-threaded kernel, and no other multi-threaded one is started.
      await client.rebuild(doc(2));
      await client.bodyProps();
      await settle();
      expect(single.terminated).toBe(false);
      expect(threaded.length).toBe(1);
    });

    it("starts a kernel of the same kind when the running one broke nearly full", async () => {
      let crash = false;
      const old = new FakeWorker((req) =>
        crash
          ? { type: "crashed", seq: req.seq, message: "Aborted()", threads: true }
          : built(req.seq, 3.5 * GB),
      );
      const kinds: string[] = [];
      // No room to warm one up in time (`above` out of reach): the kernel breaks first.
      const client = new KernelClient(
        old as unknown as Worker,
        () => (kinds.push("single"), new FakeWorker((req) => built(req.seq, GB)) as unknown as Worker),
        {
          worker: () => (
            kinds.push("same"),
            new FakeWorker((req) => built(req.seq, GB)) as unknown as Worker
          ),
          above: 5 * GB,
        },
      );
      await client.rebuild(doc(1));
      crash = true;
      await client.rebuild(doc(2));
      expect(kinds).toEqual(["same"]);
    });
  });
});
