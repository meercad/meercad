/**
 * What a project looked like when it was last built, so it shows at once when opened again.
 *
 * Opening a design replays its whole feature history in the kernel and meshes every part; a big
 * design (threads, imported STEP parts, many fillets) takes seconds to minutes. The finished result
 * (report and meshes) is kept per project on this device, in IndexedDB, never in the file: it is
 * large (tens of MB for a big assembly) and can always be computed again. When a project opens and
 * its document is exactly the one the result was made from, the result is shown at once while the
 * kernel builds the real one in the background; that replaces it when done (same faces, same
 * picks). Anything that needs the kernel (editing, measuring, exporting) waits behind that rebuild
 * in the kernel's queue, as before.
 *
 * An entry is found by the project and used only for the same document, mesh settings and kernel
 * build (the worker script's URL carries a content hash in a built app). The least recently used
 * entries go once the cache is larger than its budget.
 *
 * On the Mac the finished parts themselves are kept too (the kernel's shapes, packed): the kernel
 * reads them in a second or two and answers from them at once, while a second kernel builds the
 * design's steps (see KernelClient.adoptWhen). Each part is stored once under the name of its
 * contents, so after a change only the changed parts are written.
 */
import { designOf } from "@meercad/model";
import type { KeptPart, RebuildOutput } from "@meercad/kernel/client";
import type { MeercadDocument } from "@meercad/schema";

/** Raise when what is stored changes shape. */
const FORMAT = 1;
const DB_NAME = "meercad-open-cache";
const OUTPUTS = "outputs";
const META = "meta";
/** Per project: which parts its design consists of (see Manifest). */
const DESIGNS = "designs";
/** The parts' packed shapes, by project and the part's key. */
const PARTS = "parts";
/** Touch devices (iPad, iPhone) get a smaller share of storage. */
const coarsePointer = typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;
let BUDGET = (coarsePointer ? 256 : 768) * 1024 * 1024;

/** For tests: another budget in bytes. */
export function setBudget(bytes: number): void {
  BUDGET = bytes;
}

/** How the meshes were made: the same document gives other triangles with other settings. */
export interface MeshOptions {
  /** The kernel build (the worker script's URL, which carries a content hash in a built app). */
  build: string;
  /** The kernel's `meshCoarse` (2 on touch devices). */
  coarse: number;
  /** Surface textures shown (a textured part's triangles differ). */
  textures: boolean;
}

interface Stored {
  key: string;
  output: RebuildOutput;
}
interface Meta {
  bytes: number;
  at: number;
  /** Bytes of the project's kept parts (absent: none). */
  parts?: number;
}
/** The kept parts of a project's design: everything but the shapes, which lie in PARTS. */
interface Manifest {
  key: string;
  parts: (Omit<KeptPart, "shape"> & { bytes: number; packed: boolean })[];
}

/** 53-bit string hash (cyrb53): enough to tell documents apart, and quick on megabytes of JSON. */
export function hashText(s: string): string {
  let h1 = 0xdeadbeef ^ s.length;
  let h2 = 0x41c6ce57 ^ s.length;

  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }

  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);

  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/** Identifies a build result: the document as a whole, the mesh settings and the kernel build. */
export function outputKey(doc: MeercadDocument, opts: MeshOptions): string {
  // The design alone: saved versions change nothing of what is built, and a design with 90 of
  // them was 40 MB of text to hash after every rebuild.
  const text = JSON.stringify(designOf(doc));

  return `${FORMAT}|${opts.build}|${opts.coarse}|${opts.textures ? 1 : 0}|${text.length}|${hashText(text)}`;
}

/** Bytes an output takes (its typed arrays; the report is small next to them). */
export function outputBytes(o: RebuildOutput): number {
  let n = 0;

  for (const mesh of o.meshes) {
    n +=
      mesh.positions.byteLength +
      mesh.normals.byteLength +
      mesh.indices.byteLength +
      mesh.faceRanges.byteLength +
      mesh.edgeLines.byteLength +
      mesh.edgeRanges.byteLength;
  }

  for (const r of o.references) n += r.positions.byteLength + r.indices.byteLength;

  return n + 4096;
}

let opened: Promise<IDBDatabase | null> | null = null;

function db(): Promise<IDBDatabase | null> {
  opened ??= new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, 2);

      req.onupgradeneeded = () => {
        const has = (name: string) => !!req.result.objectStoreNames?.contains(name);

        for (const name of [OUTPUTS, META, DESIGNS, PARTS]) {
          if (!has(name)) req.result.createObjectStore(name);
        }
      };

      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      // No IndexedDB (private mode, tests): every project builds as before.
      resolve(null);
    }
  });

  return opened;
}

const done = (transaction: IDBTransaction) =>
  new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
const result = <T>(req: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

/** Results last written per project in this window, so the same one is not written again. */
const written = new Map<string, string>();

/** The kept result for `project`, if it was made from exactly `key`. */
export async function readOutput(project: string, key: string): Promise<RebuildOutput | null> {
  const database = await db();
  if (!database) return null;

  try {
    const transaction = database.transaction([OUTPUTS, META], "readwrite");
    const stored = (await result(transaction.objectStore(OUTPUTS).get(project))) as Stored | undefined;

    if (!stored || stored.key !== key) {
      // Whatever this window wrote is gone or outdated (storage cleared, another window): write again.
      written.delete(project);

      return null;
    }

    const meta = (await result(transaction.objectStore(META).get(project))) as Meta | undefined;
    transaction
      .objectStore(META)
      .put({ bytes: meta?.bytes ?? outputBytes(stored.output), at: Date.now() } satisfies Meta, project);

    return stored.output;
  } catch {
    return null;
  }
}

/** Keeps `output` (built from `key`) as the project's result, making room by dropping the oldest. */
export async function writeOutput(project: string, key: string, output: RebuildOutput): Promise<void> {
  if (written.get(project) === key) return;

  const bytes = outputBytes(output);
  if (bytes > BUDGET / 2) return;

  const database = await db();
  if (!database) return;

  try {
    const metaTx = database.transaction(META, "readonly");
    const all = new Map<string, Meta>();
    const keys = (await result(metaTx.objectStore(META).getAllKeys())) as string[];
    const metas = (await result(metaTx.objectStore(META).getAll())) as Meta[];
    keys.forEach((k, i) => all.set(k, metas[i]!));
    all.delete(project);

    const size = (m: Meta) => m.bytes + (m.parts ?? 0);
    let total = bytes + [...all.values()].reduce((n, m) => n + size(m), 0);
    const drop: string[] = [];

    for (const [k, m] of [...all].sort((a, b) => a[1].at - b[1].at)) {
      if (total <= BUDGET) break;

      drop.push(k);
      total -= size(m);
    }

    for (const k of drop) await dropParts(database, k);

    const transaction = database.transaction([OUTPUTS, META], "readwrite");

    for (const k of drop) {
      transaction.objectStore(OUTPUTS).delete(k);
      transaction.objectStore(META).delete(k);
    }

    transaction.objectStore(OUTPUTS).put({ key, output } satisfies Stored, project);
    // Its parts are written after it (writeParts), for this result or not at all.
    transaction.objectStore(META).put({ bytes, at: Date.now() } satisfies Meta, project);
    await done(transaction);
    written.set(project, key);
  } catch {
    // Out of space or storage cleared: the project simply builds when opened.
  }
}

/** Forgets a project's result (it was deleted). */
export async function dropOutput(project: string): Promise<void> {
  written.delete(project);

  const database = await db();
  if (!database) return;

  try {
    await dropParts(database, project);

    const transaction = database.transaction([OUTPUTS, META], "readwrite");
    transaction.objectStore(OUTPUTS).delete(project);
    transaction.objectStore(META).delete(project);
    await done(transaction);
  } catch {
    // Left for the budget to remove.
  }
}

// ---------------------------------------------------------------- the parts themselves

const partKey = (project: string, key: string) => `${project}|${key}`;

/** Packs bytes (gzip) where the platform can; `packed` says whether it did. */
async function pack(bytes: Uint8Array): Promise<{ bytes: Uint8Array; packed: boolean }> {
  try {
    const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new CompressionStream("gzip"));

    return { bytes: new Uint8Array(await new Response(stream).arrayBuffer()), packed: true };
  } catch {
    return { bytes, packed: false };
  }
}

async function unpack(bytes: Uint8Array, packed: boolean): Promise<Uint8Array> {
  if (!packed) return bytes;

  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip"));

  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function dropParts(database: IDBDatabase, project: string): Promise<void> {
  const transaction = database.transaction([DESIGNS, PARTS], "readwrite");
  const manifest = (await result(transaction.objectStore(DESIGNS).get(project))) as Manifest | undefined;

  for (const part of manifest?.parts ?? []) transaction.objectStore(PARTS).delete(partKey(project, part.key));

  transaction.objectStore(DESIGNS).delete(project);
  await done(transaction);
}

/** The kept parts of `project`, if they are the parts of exactly `key` and all of them are there. */
export async function readParts(project: string, key: string): Promise<KeptPart[] | null> {
  const database = await db();
  if (!database) return null;

  try {
    const transaction = database.transaction([DESIGNS, PARTS], "readonly");
    const manifest = (await result(transaction.objectStore(DESIGNS).get(project))) as Manifest | undefined;
    if (!manifest || manifest.key !== key) return null;

    const stored = await Promise.all(
      manifest.parts.map(
        (part) =>
          result(transaction.objectStore(PARTS).get(partKey(project, part.key))) as Promise<
            Uint8Array | undefined
          >,
      ),
    );
    if (stored.some((bytes) => !bytes)) return null;

    return await Promise.all(
      manifest.parts.map(async ({ bytes: _bytes, packed, ...part }, i) => ({
        ...part,
        shape: await unpack(stored[i]!, packed),
      })),
    );
  } catch {
    return null;
  }
}

/**
 * Keeps the parts of the project's design as built from `key`. `keep` asks the kernel for them,
 * given the keys of the parts stored already (those come back without their bytes); it answers null
 * when there is nothing to keep. Parts the design no longer has are removed. Only for a project
 * whose result is kept too (writeOutput), and within the same budget.
 */
export async function writeParts(
  project: string,
  key: string,
  keep: (have: string[]) => Promise<KeptPart[] | null>,
): Promise<void> {
  const database = await db();
  if (!database || written.get(project) !== key) return;

  try {
    const before = (await result(
      database.transaction(DESIGNS, "readonly").objectStore(DESIGNS).get(project),
    )) as Manifest | undefined;
    if (before?.key === key) return;

    const had = new Map((before?.parts ?? []).map((part) => [part.key, part]));
    const parts = await keep([...had.keys()]);
    if (!parts) return;

    // Packed before the transaction opens: it would close while waiting for the packing.
    const fresh = new Map<string, { bytes: Uint8Array; packed: boolean }>();

    for (const part of parts) {
      if (part.shape && !fresh.has(part.key)) fresh.set(part.key, await pack(part.shape));
    }

    const manifest: Manifest = {
      key,
      parts: parts.map(({ shape: _shape, ...part }) => {
        const packed = fresh.get(part.key);
        const kept = had.get(part.key);
        if (!packed && !kept) throw new Error("a part came without its shape");

        return {
          ...part,
          bytes: packed ? packed.bytes.byteLength : kept!.bytes,
          packed: packed ? packed.packed : kept!.packed,
        };
      }),
    };
    const total = [...new Map(manifest.parts.map((part) => [part.key, part.bytes])).values()].reduce(
      (n, b) => n + b,
      0,
    );
    if (total > BUDGET / 2) return;

    const transaction = database.transaction([DESIGNS, PARTS, META], "readwrite");
    const now = new Set(manifest.parts.map((part) => part.key));

    for (const old of had.keys()) {
      if (!now.has(old)) transaction.objectStore(PARTS).delete(partKey(project, old));
    }

    for (const [k, stored] of fresh) transaction.objectStore(PARTS).put(stored.bytes, partKey(project, k));

    transaction.objectStore(DESIGNS).put(manifest, project);

    const meta = (await result(transaction.objectStore(META).get(project))) as Meta | undefined;
    if (meta) transaction.objectStore(META).put({ ...meta, parts: total } satisfies Meta, project);

    await done(transaction);
  } catch {
    // Out of space or storage cleared: the project simply builds when opened.
  }
}
