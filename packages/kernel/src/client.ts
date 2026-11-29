import type { MeercadDocument } from "@meercad/schema";
import type { BodyMesh, BodySummary } from "./mesh.js";
import type { KeptMesh, WorkerRequest, WorkerResponse } from "./protocol.js";
import type { RebuildReport, ReferenceView } from "./session.js";
import type { Clearance, Measurement, PickRef, StepPart } from "./tools.js";
import type { DrawingView, ViewName } from "./drawing.js";
import type { KeptPart } from "./snapshot.js";

export type { KeptPart } from "./snapshot.js";
export type { Measurement, PickRef } from "./tools.js";
export type { DrawingView, ViewName } from "./drawing.js";

export interface RebuildOutput {
  report: RebuildReport;
  meshes: BodyMesh[];
  references: ReferenceView[];
}

export class SupersededError extends Error {
  constructor() {
    super("superseded by a newer rebuild");
  }
}

export type RebuildProgress = (p: { index: number; total: number; feature: string }) => void;
type Pending = {
  req: WorkerRequest;
  retried: boolean;
  resolve: (response: WorkerResponse) => void;
  reject: (error: Error) => void;
  onProgress?: RebuildProgress;
};
type Distribute<T> = T extends unknown ? Omit<T, "seq"> : never;

/**
 * Starting a fresh kernel before the running one is full. OCCT keeps some memory of every cut and
 * join for good (about 1 MB per step of a big design), so over a long session the kernel's 4 GB fill
 * up, and a kernel that breaks in the middle of a request costs that request and a whole rebuild.
 * Instead a second worker builds the open design in the background and takes over between two
 * requests; nothing is waited for. Only where there is room for two kernels at once (the Mac).
 */
export interface Renewal {
  /** A worker like the running one. */
  worker: () => Worker;
  /** Renew once the kernel's memory is above this (bytes; default 2.6 GB) … */
  above?: number;
  /** … and has grown by this much since the design was first built in it (bytes; default 600 MB). */
  grown?: number;
}

const GB = 2 ** 30;
/**
 * How often a multi-threaded kernel may take over again after one broke on the model (see
 * KernelClient.backToThreads).
 */
const BACK_TO_THREADS = 2;

/** A kernel being warmed up to take over (see Renewal). */
interface Spare {
  worker: Worker;
  /** The rebuild it has finished, and the one it is working on. */
  built: WorkerRequest | null;
  building: WorkerRequest | null;
  meshes: BodyMesh[];
  memory: number;
}

const sameArray = (a: ArrayLike<number>, b: ArrayLike<number>) => {
  if (a.length !== b.length) return false;

  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;

  return true;
};

const sameMesh = (a: BodyMesh, b: BodyMesh) =>
  sameArray(a.indices, b.indices) &&
  sameArray(a.positions, b.positions) &&
  sameArray(a.faceRanges, b.faceRanges) &&
  sameArray(a.edgeLines, b.edgeLines);

/**
 * Main-thread handle to the kernel worker. When OCCT breaks inside the worker (a WebAssembly runtime
 * error, after which its memory cannot be trusted), `replace` gives a new worker: the open requests
 * go to it once more, after the last document so exports and measuring still have a model. A
 * request that breaks the new worker too fails with the error.
 */
export class KernelClient {
  private seq = 0;
  /** When the latest message from the worker arrived (ms since the epoch). */
  private lastReceived = 0;
  private pending = new Map<number, Pending>();
  private lastRebuild: WorkerRequest | null = null;
  private worker!: Worker;
  readonly ready: Promise<{ initMs: number; threads: boolean }>;
  private onReady!: (v: { initMs: number; threads: boolean }) => void;
  private onFatal!: (error: Error) => void;
  /**
   * The meshes of the last main-session rebuild by body id, to put back the ones the worker only
   * names as unchanged (KeptMesh); null when they are not known, then the next rebuild asks for all.
   */
  private known: Map<string, BodyMesh> | null = new Map();
  /** The kernel's memory (bytes) after the first rebuild in this worker and after the latest. */
  private memory = { start: 0, now: 0 };
  private spare: Spare | null = null;
  private coarse: number | null = null;
  /** How often a fresh kernel has taken over (see Renewal). */
  renewed = 0;
  /**
   * A multi-threaded kernel broke on the model and a single-threaded one carries on (see `crashed`):
   * once the open requests are answered, a multi-threaded kernel builds the design in the background
   * and takes over again, as in a Renewal. Without that, everything after one break ran on a single
   * core until the app was restarted (booleans on a big design about ten times slower).
   */
  private backToThreads = false;
  /**
   * Kept parts the kernel answers from while a second kernel builds the design (see adoptWhen): the
   * design they are the parts of (as text), its kept result, and `done` once the second kernel has
   * taken over or given up.
   */
  private adopted: { text: string; output: RebuildOutput; done: Promise<void>; finish: () => void } | null =
    null;

  /** A look-up of kept parts under way: rebuilds wait for it (see adoptWhen). */
  private gate: Promise<void> | null = null;
  /**
   * Multi-threaded kernels that broke on a model; after BACK_TO_THREADS of them the single-threaded one
   * stays.
   */
  private threadedBreaks = 0;
  /** The kernel's memory after the latest rebuild (bytes; 0 before the first). */
  get memoryUsed(): number {
    return this.memory.now;
  }

  constructor(
    worker: Worker,
    private readonly replace?: (crashed: { threads: boolean; message: string }) => Worker,
    private readonly renewal?: Renewal,
  ) {
    this.ready = new Promise((res, rej) => {
      this.onReady = res;
      this.onFatal = rej;
    });
    this.attach(worker);
  }

  private attach(worker: Worker): void {
    this.worker = worker;
    // A new worker has sent nothing yet, so it names no mesh as kept.
    this.known = new Map();
    worker.addEventListener("message", (event: MessageEvent<WorkerResponse>) => {
      if (worker !== this.worker) return;

      this.lastReceived = performance.timeOrigin + performance.now();

      const msg = event.data;
      if (msg.type === "ready") return this.onReady({ initMs: msg.initMs, threads: msg.threads });

      if (msg.type === "fatal") {
        const err = new Error(msg.message);
        this.onFatal(err);
        for (const pending of this.pending.values()) pending.reject(err);
        this.pending.clear();

        return;
      }

      if (msg.type === "crashed") return this.crashed(msg);

      const pending = this.pending.get(msg.seq);

      if (msg.type === "rebuilt" && (!pending || pending.req.type === "rebuild")) {
        // Every main-session result moves the known meshes on, also one nobody waits for any more.
        const meshes = this.restore(msg.meshes);

        if (!meshes) {
          this.pending.delete(msg.seq);

          return pending?.reject(new Error("the geometry kernel's meshes got out of step; build again"));
        }

        msg.meshes = meshes;
      }

      // The worker's memory, whichever session built (previews and pictures too).
      const memory = msg.type === "rebuilt" ? msg.report.kernelMemory : undefined;
      if (memory) this.memory = { start: this.memory.start || memory, now: memory };
      if (!pending) return;

      if (msg.type === "progress") {
        return pending.onProgress?.({ index: msg.index, total: msg.total, feature: msg.feature });
      }

      this.pending.delete(msg.seq);

      if (msg.type === "failed") {
        pending.reject(msg.message === "superseded" ? new SupersededError() : new Error(msg.message));
      } else {
        if (msg.type === "rebuilt" && pending.req.type === "rebuild") this.lastRebuild = pending.req;

        pending.resolve(msg);
      }

      if (this.spare) this.takeOver();
      else this.renew();
    });
  }

  /**
   * Starts warming up a fresh kernel once this one's memory has grown far enough (see Renewal), or
   * at once (`now`: this one holds kept parts only, see adoptWhen).
   */
  private renew(now = false): void {
    const r = this.renewal;
    if (!r || this.spare || !this.lastRebuild) return;

    if (
      !now &&
      !this.backToThreads &&
      (this.memory.now < (r.above ?? 2.6 * GB) || this.memory.now - this.memory.start < (r.grown ?? 0.6 * GB))
    ) {
      return;
    }

    const worker = r.worker();
    const spare: Spare = { worker, built: null, building: null, meshes: [], memory: 0 };
    this.spare = spare;
    worker.addEventListener("message", (event: MessageEvent<WorkerResponse>) => {
      if (this.spare !== spare) return;

      const msg = event.data;

      if (msg.type === "fatal" || msg.type === "crashed" || msg.type === "failed") {
        // No fresh kernel this time: go on in the running one, and try again when it has grown more.
        // (A multi-threaded one that breaks on the design again is not tried any more.)
        worker.terminate();
        this.spare = null;
        this.backToThreads = false;
        this.memory.start = this.memory.now;
        // Kept parts with no kernel to build the design beside them: this one builds it when asked.
        this.letGo();

        return;
      }

      if (msg.type !== "rebuilt") return;

      spare.built = spare.building;
      spare.building = null;
      spare.meshes = msg.meshes as BodyMesh[];
      spare.memory = msg.report.kernelMemory ?? 0;
      this.takeOver();
    });

    if (this.coarse !== null) {
      worker.postMessage({ type: "configure", seq: -1, meshCoarse: this.coarse } satisfies WorkerRequest);
    }

    this.warm(spare);
  }

  private warm(spare: Spare): void {
    spare.building = this.lastRebuild;
    spare.worker.postMessage({ ...this.lastRebuild!, seq: -1, fresh: true });
  }

  /** The warmed-up kernel takes over, between two requests and once it holds the design as it is now. */
  private takeOver(): void {
    const spare = this.spare;
    if (!spare || !spare.built || spare.building || this.pending.size) return;
    if (spare.built !== this.lastRebuild) return this.warm(spare);

    const before = this.known;
    this.spare = null;
    this.worker.terminate();
    this.attach(spare.worker);
    // Its meshes are the ones it will name as kept. A part whose mesh came out the same keeps the
    // object the page already shows, so the view does not load every part again.
    this.known = new Map(
      spare.meshes.map((mesh) => {
        const had = before?.get(mesh.bodyId);

        return [mesh.bodyId, had && sameMesh(had, mesh) ? had : mesh];
      }),
    );
    this.memory = { start: spare.memory, now: spare.memory };
    this.backToThreads = false;
    this.renewed++;
    this.letGo();
  }

  /** The kept parts have served: rebuilds waiting for the built design go on. */
  private letGo(): void {
    this.adopted?.finish();
    this.adopted = null;
  }

  /** Whether kept parts can stand in while the design is built (only with room for a second kernel). */
  get canAdopt(): boolean {
    return !!this.renewal;
  }

  /** Whether the kernel answers from kept parts right now (the design is being built beside it). */
  get answeringFromKept(): boolean {
    return !!this.adopted;
  }

  /**
   * The finished parts of the last rebuild, to keep for the next opening (see snapshot.ts); null
   * when there are none or they cannot be kept. `have`: keys of parts the caller holds already.
   */
  async keep(have: readonly string[] = []): Promise<KeptPart[] | null> {
    if (this.adopted) return null;

    const response = await this.send({ type: "keep", have: [...have] });
    if (response.type !== "kept") throw new Error("unexpected response");

    return response.parts;
  }

  /**
   * A design opens: `lookup` finds the parts and the result kept from its last build, if any. Until
   * it is back, rebuilds wait. With kept parts the kernel reads them (a second or two for hundreds
   * of parts) and answers from them at once: the same design "rebuilds" to the kept result, and
   * measuring, gap checks and exports work on the kept parts. A second kernel builds the design
   * step by step meanwhile and takes over between two requests; a change to the design waits for
   * that, then costs what a change costs. Without kept parts, or without room for a second kernel,
   * everything is as before.
   */
  adoptWhen(
    lookup: Promise<{ doc: MeercadDocument; parts: KeptPart[]; output: RebuildOutput } | null>,
  ): void {
    this.letGo();

    const gate: Promise<void> = lookup
      .then(async (kept) => {
        if (!kept || this.gate !== gate || !this.renewal || this.spare) return;

        const built = {
          type: "rebuild",
          seq: 0,
          doc: design(kept.doc),
          props: false,
        } satisfies WorkerRequest;
        const response = await this.send(
          { type: "adopt", parts: kept.parts },
          undefined,
          kept.parts.flatMap((part) => (part.shape ? [part.shape.buffer as ArrayBuffer] : [])),
        );
        if (response.type !== "adopted" || this.gate !== gate) return;

        let finish = () => undefined as void;
        const done = new Promise<void>((resolve) => (finish = resolve));
        this.adopted = { text: JSON.stringify(built.doc), output: kept.output, done, finish };
        this.lastRebuild = built;
        // The view shows the kept meshes: a part the built design meshes the same keeps its object.
        this.known = new Map(kept.output.meshes.map((mesh) => [mesh.bodyId, mesh]));
        this.renew(true);
        // No second kernel after all.
        if (!this.spare) this.letGo();
      })
      .catch(() => undefined)
      .finally(() => {
        if (this.gate === gate) this.gate = null;
      });
    this.gate = gate;
  }

  /** Waits while kept parts are looked up, and for the built design when `doc` is not the kept one. */
  private async builtFor(doc: MeercadDocument | null): Promise<RebuildOutput | null> {
    while (this.gate) await this.gate;

    const adopted = this.adopted;
    if (!adopted) return null;
    if (doc && JSON.stringify(design(doc)) === adopted.text) return adopted.output;

    await adopted.done;

    return null;
  }

  private restore(list: (BodyMesh | KeptMesh)[]): BodyMesh[] | null {
    const known = this.known;
    const out: BodyMesh[] = [];

    for (const m of list) {
      const mesh = "kept" in m ? known?.get(m.bodyId) : m;

      if (!mesh) {
        this.known = null;

        return null;
      }

      out.push(mesh);
    }

    this.known = new Map(out.map((mesh) => [mesh.bodyId, mesh]));

    return out;
  }

  private crashed(msg: Extract<WorkerResponse, { type: "crashed" }>): void {
    const culprit = this.pending.get(msg.seq);

    if (!this.replace) {
      for (const pending of this.pending.values()) pending.reject(new Error(msg.message));
      this.pending.clear();

      return;
    }

    console.warn(`geometry kernel broke (${msg.message}); starting a new one`);
    this.letGo();
    this.worker.terminate();
    this.spare?.worker.terminate();
    this.spare = null;

    // A kernel that broke when it was nearly full ran out of memory: a fresh one of the same kind
    // has room again. Otherwise the model broke OCCT, and `replace` gives a kernel that copes better.
    const full = this.renewal && this.memory.now > 3.2 * GB;
    // The single-threaded kernel is for the request that broke the other one, not for good.
    if (!full && msg.threads && this.renewal) this.backToThreads = ++this.threadedBreaks <= BACK_TO_THREADS;

    this.memory = { start: 0, now: 0 };
    this.attach(full ? this.renewal!.worker() : this.replace({ threads: msg.threads, message: msg.message }));

    if (this.coarse !== null) {
      this.worker.postMessage({
        type: "configure",
        seq: ++this.seq,
        meshCoarse: this.coarse,
      } satisfies WorkerRequest);
    }

    if (culprit?.retried) {
      this.pending.delete(msg.seq);
      culprit.reject(new Error(`the geometry kernel broke: ${msg.message}`));
    }

    if (culprit) culprit.retried = true;

    // The new worker knows no model yet: the last one first, unless a newer rebuild is waiting.
    const open = [...this.pending.entries()].sort(([a], [b]) => a - b);

    if (this.lastRebuild && !open.some(([, pending]) => pending.req.type === "rebuild")) {
      this.worker.postMessage({ ...this.lastRebuild, seq: ++this.seq });
    }

    for (const [, pending] of open) this.worker.postMessage(pending.req);
  }

  /**
   * Starts over in a fresh kernel from `worker` when this one holds more than `above` bytes, and says
   * whether it did. For the iPad and iPhone, where a second kernel does not fit (see Renewal): before
   * another design is built there, since OCCT does not give back what the last one took and the
   * kernels of two big designs one after the other outgrow the page. Requests still open reject with
   * SupersededError; the fresh kernel knows no design until the next rebuild.
   */
  restartIfAbove(above: number, worker: () => Worker): boolean {
    if (this.memory.now <= above) return false;

    this.restart(worker());

    return true;
  }

  /**
   * Goes on in `worker` from now on, e.g. a kernel of another kind (single-threaded for a big design
   * on the iPad). As restartIfAbove: requests still open reject with SupersededError.
   */
  restart(worker: Worker): void {
    this.spare?.worker.terminate();
    this.spare = null;
    this.letGo();
    this.worker.terminate();
    for (const pending of this.pending.values()) pending.reject(new SupersededError());
    this.pending.clear();
    this.lastRebuild = null;
    this.memory = { start: 0, now: 0 };
    this.attach(worker);

    if (this.coarse !== null) {
      this.worker.postMessage({
        type: "configure",
        seq: ++this.seq,
        meshCoarse: this.coarse,
      } satisfies WorkerRequest);
    }

    this.renewed++;
  }

  /**
   * Rebuilds the document. Older rebuilds still queued reject with SupersededError. `props: false`
   * leaves out volume and surface area (NaN), which are slow to integrate on curved parts.
   */
  async rebuild(
    doc: MeercadDocument,
    opts: { props?: boolean; draft?: boolean; textures?: boolean; onProgress?: RebuildProgress } = {},
  ): Promise<RebuildOutput> {
    const kept = await this.builtFor(doc);
    if (kept) return kept;

    const sent = performance.timeOrigin + performance.now();
    const response = await this.send(
      {
        type: "rebuild",
        doc: design(doc),
        ...(this.known ? {} : { fresh: true }),
        ...(opts.props === false ? { props: false } : {}),
        ...(opts.draft ? { draft: true } : {}),
        ...(opts.textures === false ? { textures: false } : {}),
      },
      opts.onProgress,
    );
    if (response.type !== "rebuilt") throw new Error("unexpected response");

    if (response.report.timing) {
      response.report.timing = { ...response.report.timing, sent, received: this.lastReceived };
    }

    return {
      report: response.report,
      meshes: response.meshes as BodyMesh[],
      references: response.references,
    };
  }

  /** Rebuilds without touching the main session (AI proposals, feature previews). */
  async sandbox(doc: MeercadDocument): Promise<RebuildOutput> {
    // A preview shares the design's steps: it waits until they are built.
    await this.builtFor(null);

    const response = await this.send({ type: "sandbox", doc: design(doc) });
    if (response.type !== "rebuilt") throw new Error("unexpected response");

    // A sandbox session never names a mesh as kept.
    return {
      report: response.report,
      meshes: response.meshes as BodyMesh[],
      references: response.references,
    };
  }

  /** Loosens tessellation by `meshCoarse` for all later rebuilds. */
  async configure(meshCoarse: number): Promise<void> {
    this.coarse = meshCoarse;
    await this.send({ type: "configure", meshCoarse });
  }

  /** Volume and surface area of the last rebuild's bodies (after `props: false` rebuilds). */
  async bodyProps(): Promise<BodySummary[]> {
    // The kept result has them: measuring every kept part again would hold the kernel up for nothing.
    if (this.adopted) return this.adopted.output.report.bodies;

    const response = await this.send({ type: "props" });
    if (response.type !== "props") throw new Error("unexpected response");

    return response.bodies;
  }

  async exportStep(bodies?: string[], parts?: StepPart[]): Promise<Uint8Array> {
    const response = await this.send({
      type: "export_step",
      ...(bodies ? { bodies } : {}),
      ...(parts ? { parts } : {}),
    });
    if (response.type !== "exported") throw new Error("unexpected response");

    return response.data;
  }

  /** Print/CNC-quality triangles for STL/3MF export. */
  async exportMeshes(bodies?: string[]): Promise<BodyMesh[]> {
    const response = await this.send({ type: "export_mesh", ...(bodies ? { bodies } : {}) });
    if (response.type !== "exported_mesh") throw new Error("unexpected response");

    return response.meshes;
  }

  /**
   * `skip`: parts left out altogether. `rigid`: parts with the same number are held together; their
   * pairs are left out.
   */
  /**
   * Overlaps of parts where they are modelled, for a big design: only pairs with one of `parts` (all
   * when left out), only parts reaching into `box`, and at most `budgetMs` of work; `left` counts
   * the pairs there was no time for, `fine` the imported meshes too fine to check (see FINE_MESH_FACES).
   */
  async overlaps(
    parts: string[],
    limits: {
      box?: { min: [number, number, number]; max: [number, number, number] };
      budgetMs?: number;
    } = {},
  ): Promise<{ pairs: Clearance[]; left: number; fine: string[] }> {
    const response = await this.send({ type: "clearance", moving: parts, poses: {}, within: 0, ...limits });
    if (response.type !== "clearances") throw new Error("unexpected response");

    return { pairs: response.result, left: response.left ?? 0, fine: response.fine ?? [] };
  }

  async clearances(
    moving: string[],
    poses: Record<string, number[]>,
    within?: number,
    skip?: string[],
    rigid?: Record<string, number>,
  ): Promise<Clearance[]> {
    return (await this.clearancesIn(moving, poses, within, skip, rigid)).pairs;
  }

  /** As `clearances`, within `budgetMs`: `left` counts the pairs there was no time for. */
  async clearancesIn(
    moving: string[],
    poses: Record<string, number[]>,
    within?: number,
    skip?: string[],
    rigid?: Record<string, number>,
    budgetMs?: number,
  ): Promise<{ pairs: Clearance[]; left: number }> {
    const response = await this.send({
      type: "clearance",
      moving,
      poses,
      ...(within !== undefined ? { within } : {}),
      ...(skip?.length ? { skip } : {}),
      ...(rigid && Object.keys(rigid).length ? { rigid } : {}),
      ...(budgetMs !== undefined ? { budgetMs } : {}),
    });
    if (response.type !== "clearances") throw new Error("unexpected response");

    return { pairs: response.result, left: response.left ?? 0 };
  }

  /** Views of the parts for a technical drawing, visible and hidden lines. */
  async drawing(views: ViewName[], bodies?: string[], doc?: MeercadDocument): Promise<DrawingView[]> {
    const response = await this.send({
      type: "drawing",
      views,
      ...(bodies ? { bodies } : {}),
      ...(doc ? { doc: design(doc) } : {}),
    });
    if (response.type !== "drawn") throw new Error("unexpected response");

    return response.views;
  }

  async measure(a: PickRef, b?: PickRef): Promise<Measurement> {
    const response = await this.send({ type: "measure", a, ...(b ? { b } : {}) });
    if (response.type !== "measured") throw new Error("unexpected response");

    return response.result;
  }

  private send(
    req: Distribute<WorkerRequest>,
    onProgress?: RebuildProgress,
    transfer: Transferable[] = [],
  ): Promise<WorkerResponse> {
    return new Promise((resolve, reject) => {
      const full = { ...req, seq: ++this.seq } as WorkerRequest;
      this.pending.set(full.seq, {
        req: full,
        retried: false,
        resolve,
        reject,
        ...(onProgress ? { onProgress } : {}),
      });
      this.worker.postMessage(full, transfer);
    });
  }

  terminate(): void {
    this.worker.terminate();
  }
}

/**
 * The document without its saved versions and mesh pictures: the worker builds the design only,
 * and need not be sent the versions' files or the textures (which only change the look).
 */
function design(doc: MeercadDocument): MeercadDocument {
  const textured = doc.features.some((feature) => feature.op === "import" && feature.texture);
  if (!doc.versions && !doc.blobs && !textured) return doc;

  const { versions: _v, blobs: _b, ...rest } = doc;

  if (textured) {
    rest.features = rest.features.map((feature) =>
      feature.op === "import" && feature.texture ? (({ texture: _t, ...plain }) => plain)(feature) : feature,
    );
  }

  return rest;
}
