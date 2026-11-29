/**
 * The finished parts of a design as bytes, and back: what lets a project open without building it
 * again. A design of 2100 steps takes the kernel half a minute to replay; its 613 finished parts are
 * written in half a second and read in about as long (OCCT's binary shape format). Faces and edges
 * come back in the same order, so the tags (by face index) still fit.
 *
 * Only the parts are kept, not how they came to be: a kernel that read them answers everything asked
 * of the finished model (measuring, gaps, exports, drawings), and the design is built step by step
 * in a second kernel meanwhile, which takes over for changes (see KernelClient.adopt).
 */
import { Arena } from "./arena.js";
import { Body } from "./body.js";
import type { OC } from "./occt.js";
import type { ModelState } from "./state.js";

/** One part as kept: `shape` is left out for a part the page says it has already (by `key`). */
export interface KeptPart {
  id: string;
  /** Names the part's contents (a hash of its bytes): the same part is stored once. */
  key: string;
  shape?: Uint8Array;
  faceTags: string[][];
  sourceMesh?: Float32Array;
  sourceFeature?: string;
  preciseProps?: boolean;
  displayCoarse?: number;
  exportTolerance?: { linear: number; angular: number };
}

const FILE = "/kept-part.bin";
const keys = new WeakMap<Body, string>();

/** 64 bits of FNV-1a over the bytes, as text. */
export function bytesKey(bytes: Uint8Array): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;

  for (let i = 0; i < bytes.length; i++) {
    const c = bytes[i]!;
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ c, 0x5bd1e995);
  }

  return `${bytes.length.toString(36)}-${(h1 >>> 0).toString(36)}-${(h2 >>> 0).toString(36)}`;
}

/**
 * The parts of `state`, or null for a design whose parts cannot be kept this way (height pictures
 * live beside the parts, not in them). `have`: keys the page holds already; those parts come without
 * their bytes. A part written once is not written again while the kernel has it.
 */
export function keepParts(
  oc: OC,
  state: ModelState,
  have: ReadonlySet<string> = new Set(),
): KeptPart[] | null {
  if (state.textures?.size) return null;

  const range = new oc.Message_ProgressRange();

  try {
    return [...state.bodies.values()].map((body) => {
      let key = keys.get(body);
      let shape: Uint8Array | undefined;

      if (key === undefined || !have.has(key)) {
        if (!oc.BinTools.Write(body.shape, FILE, range)) {
          throw new Error(`part ${body.bodyId} cannot be kept`);
        }

        shape = oc.FS.readFile(FILE) as Uint8Array;
        oc.FS.unlink(FILE);
        keys.set(body, (key = bytesKey(shape)));
        if (have.has(key)) shape = undefined;
      }

      return {
        id: body.bodyId,
        key,
        ...(shape ? { shape } : {}),
        faceTags: body.faceTags,
        ...(body.sourceMesh ? { sourceMesh: body.sourceMesh } : {}),
        ...(body.sourceFeature ? { sourceFeature: body.sourceFeature } : {}),
        ...(body.preciseProps ? { preciseProps: true } : {}),
        ...(body.displayCoarse !== 1 ? { displayCoarse: body.displayCoarse } : {}),
        ...(body.exportTolerance ? { exportTolerance: body.exportTolerance } : {}),
      };
    });
  } finally {
    range.delete();
  }
}

/** A model of the kept parts (every one with its bytes), in the order given: parts only, no steps. */
export function partsState(oc: OC, parts: readonly KeptPart[]): ModelState {
  const arena = new Arena();
  const range = arena.track(new oc.Message_ProgressRange());
  const bodies = new Map<string, Body>();

  try {
    for (const part of parts) {
      if (!part.shape) throw new Error(`part ${part.id} came without its shape`);

      oc.FS.writeFile(FILE, part.shape);

      const shape = arena.track(new oc.TopoDS_Shape());
      const read = oc.BinTools.Read(shape, FILE, range);
      oc.FS.unlink(FILE);
      if (!read) throw new Error(`part ${part.id} cannot be read`);

      const body = new Body(oc, arena, part.id, shape, part.faceTags);

      if (body.faces.length !== part.faceTags.length) {
        throw new Error(`part ${part.id} came back with other faces`);
      }

      if (part.sourceMesh) body.sourceMesh = part.sourceMesh;
      if (part.sourceFeature) body.sourceFeature = part.sourceFeature;
      if (part.preciseProps) body.preciseProps = true;
      if (part.displayCoarse !== undefined) body.displayCoarse = part.displayCoarse;
      if (part.exportTolerance) body.exportTolerance = part.exportTolerance;

      keys.set(body, part.key);
      bodies.set(part.id, body);
    }
  } catch (error) {
    arena.dispose();

    throw error;
  }

  return {
    bodies,
    sketches: new Map(),
    planes: new Map(),
    tools: new Map(),
    references: new Map(),
    gears: new Map(),
    arena,
  };
}
