/** File import/export and share links. */
import {
  filamentSlots,
  objFiles,
  parseStl,
  read3mf,
  readDxf,
  readGlb,
  readObj,
  write3mf,
  writeDxf,
  writeObj,
  writeRobot,
  writeStl,
  writeSvg,
  writeUsdz,
  writeZip,
  type Curve2,
  type ObjMesh,
  type RobotActuator,
  type RobotCollision,
  type RobotLink,
  type RobotPart,
  type TexturedMesh,
  type TriangleMesh,
} from "@meercad/io";
import { IMPORT_TRIANGLES, TRIANGLE_MS, withinBudget } from "../lib/importBudget";
import type { BodyMesh } from "@meercad/kernel";
import { SupersededError } from "@meercad/kernel/client";
import { askConfirm, showNotice } from "./Ask";
import { usePrefs } from "../lib/keymap";
import { partColors } from "../lib/partColors";
import { partName } from "../lib/features";
import {
  applyOp,
  designOf,
  freeVersionName,
  massOf,
  materialById,
  motion,
  nextFeatureId,
  partMaterial,
  restored,
  versionChanges,
  versionFile,
  documentText,
} from "@meercad/model";
import { threeMfParts } from "../lib/printParts";
import {
  emptyDocument,
  validateDocument,
  type DocOp,
  type Feature,
  type MeercadDocument,
  type MeshTexture,
  type SketchConstraint,
  type SketchEntity,
} from "@meercad/schema";
import { nativeApp, shareFile, showInAr } from "../lib/native";
import { desktop } from "../lib/persistence";
import {
  apply,
  currentDoc,
  flushSave,
  holdRebuilds,
  kernel,
  newProject,
  openSketch,
  rebuildNow,
  scheduleRebuild,
  startTask,
  toast,
  useApp,
} from "../store";
import { t } from "../lib/i18n";
import { currentMechanism, currentPoses } from "../lib/mechanism";
import { sceneryOf } from "../lib/terrain";
import { exportTexture } from "../lib/meshTexture";
import { refreshSlicers, slicerFor, type SlicerId } from "../lib/slicers";

const FILTERS: Record<string, { name: string; extensions: string[] }> = {
  stl: { name: t("STL mesh"), extensions: ["stl"] },
  "3mf": { name: t("3MF package"), extensions: ["3mf"] },
  obj: { name: t("OBJ mesh"), extensions: ["obj"] },
  step: { name: t("STEP model"), extensions: ["step", "stp"] },
  dxf: { name: t("DXF drawing"), extensions: ["dxf"] },
  svg: { name: t("SVG drawing"), extensions: ["svg"] },
  ocad: { name: t("meerCAD part"), extensions: ["meercad", "meerCAD"] },
  zip: { name: t("Zip archive"), extensions: ["zip"] },
  png: { name: t("PNG picture"), extensions: ["png"] },
};

/** Saves a file: a save dialog on the Mac, the share sheet on the iPad. */
export function download(name: string, data: BlobPart): void {
  if (nativeApp) {
    const payload =
      typeof data === "string"
        ? data
        : data instanceof Uint8Array
          ? data
          : new Uint8Array(data as ArrayBuffer);
    void shareFile(name, payload).catch((error: Error) =>
      toast(t("Could not share {name}: {error}", { name, error: error.message }), "error"),
    );

    return;
  }

  const ext = name.split(".").pop() ?? "";
  const payload =
    typeof data === "string" ? data : data instanceof Uint8Array ? data : new Uint8Array(data as ArrayBuffer);
  void desktop
    ?.saveFile({ name, data: payload, ...(FILTERS[ext] ? { filters: [FILTERS[ext]!] } : {}) })
    .then((path) => path && toast(t("Saved {path}", { path })));
}

export const baseName = () =>
  (useApp.getState().project?.name ?? "model").replace(/[^\w\- ]+/g, "").trim() || "model";

/** The document with parts drawn see-through (or not). */
export function seeThroughDoc(doc: MeercadDocument, parts: readonly string[], on: boolean): MeercadDocument {
  const set = new Set(doc.seeThrough ?? []);
  for (const p of parts) on ? set.add(p) : set.delete(p);

  const next: MeercadDocument = { ...doc, seeThrough: [...set] };
  if (!set.size) delete next.seeThrough;

  // A part shown solid again forgets how much showed through it.
  if (!on && doc.seeThroughAmount) {
    const amounts = Object.fromEntries(
      Object.entries(doc.seeThroughAmount).filter(([part]) => !parts.includes(part)),
    );
    if (Object.keys(amounts).length) next.seeThroughAmount = amounts;
    else delete next.seeThroughAmount;
  }

  return next;
}

/** Parts moved in the joints panel, where they are shown: exports take them as they are seen. */
function shownPoses(ids: readonly string[]): Map<string, number[]> {
  return new Map([...currentPoses()].filter(([id, m]) => ids.includes(id) && motion.isMoved(m)));
}

/** The parts an export takes: the ones asked for, else every part not hidden. */
function exportIds(parts?: readonly string[]): string[] {
  const hidden = useApp.getState().hidden;
  const all = useApp.getState().output?.report.bodies.map((b) => b.id) ?? [];
  if (!parts) return all.filter((id) => !hidden.has(id));

  const unknown = parts.filter((p) => !all.includes(p));
  if (unknown.length) throw new Error(t("unknown part {id}", { id: unknown.join(", ") }));

  return [...parts];
}

/**
 * The files of an STL/3MF/OBJ export from a print-quality tessellation (the on-screen one is far
 * coarser), named `name`.ext; OBJ also takes the visible terrains and scans with their pictures.
 * `posed` (default) takes moved parts where they are shown. `moved` tells whether any were.
 */
export async function meshExportFiles(
  format: MeshFormat,
  opts: { parts?: readonly string[]; posed?: boolean; name?: string; materials?: boolean } = {},
): Promise<{ files: Record<string, Uint8Array>; moved: boolean; meshes: BodyMesh[] }> {
  const name = opts.name ?? baseName();
  const ids = exportIds(opts.parts);
  const surroundings =
    format === "obj" && !opts.parts && (currentDoc().references ?? []).some((reference) => !reference.hidden);
  if (!ids.length && !surroundings) throw new Error(t("Nothing to export"));

  const poses = opts.posed === false ? new Map<string, number[]>() : shownPoses(ids);
  const meshes = ids.length
    ? (await kernel.exportMeshes(ids)).map((mesh) =>
        poses.has(mesh.bodyId) ? motion.placeMesh(mesh, poses.get(mesh.bodyId)!) : mesh,
      )
    : [];

  if (format === "obj") {
    return { files: objExport(name, meshes, surroundings), moved: poses.size > 0, meshes };
  }

  return {
    files: { [`${name}.${format}`]: meshFile(format, meshes, opts.materials) },
    moved: poses.size > 0,
    meshes,
  };
}

export async function exportMesh(format: MeshFormat): Promise<void> {
  try {
    const { files, moved, meshes } = await meshExportFiles(format);
    if (moved) toast(t("Exported as shown: moved parts are where they are now"), "info");

    const names = Object.keys(files);
    if (names.length > 1) toast(t("Exported as a zip: the OBJ with its materials and pictures"), "info");

    download(
      names.length > 1 ? `${baseName()}.zip` : names[0]!,
      (names.length > 1 ? writeZip(files) : files[names[0]!]!) as BlobPart,
    );
    if (format === "3mf") tellFilaments(meshes);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (msg === t("Nothing to export")) return toast(msg, "error");

    toast(t("{format} export failed: {error}", { format: format.toUpperCase(), error: msg }), "error");
  }
}

/**
 * Opens the model in a slicer installed on this Mac: the parts as a 3MF (as Export makes it, with
 * materials if the setting is on), written to a temporary file the slicer opens. `slicer`: which
 * one, default the first installed (Bambu Studio before PrusaSlicer).
 */
export async function openInSlicer(
  slicer?: SlicerId,
  opts: { parts?: readonly string[]; posed?: boolean; materials?: boolean } = {},
): Promise<{ slicer: string; file: string; moved: boolean; meshes: BodyMesh[] }> {
  const target = slicerFor(slicer) ?? (await refreshSlicers(), slicerFor(slicer));

  if (!target || !desktop?.slicers) {
    throw new Error(
      slicer
        ? t("{name} is not installed on this Mac", {
            name: slicer === "bambu" ? "Bambu Studio" : "PrusaSlicer",
          })
        : t("No slicer installed (Bambu Studio or PrusaSlicer)"),
    );
  }

  const { files, moved, meshes } = await meshExportFiles("3mf", opts);
  const [name, data] = Object.entries(files)[0]!;
  const r = await desktop.slicers.open({ slicer: target.id, name, data });

  return { ...r, moved, meshes };
}

/** The menu's "Send to …": the model opens in the slicer, with a word on what went. */
export async function sendToSlicer(slicer: SlicerId): Promise<void> {
  try {
    const { slicer: name, moved, meshes } = await openInSlicer(slicer);
    toast(
      moved ? t("Sent to {name}, moved parts where they are now", { name }) : t("Sent to {name}", { name }),
    );
    tellFilaments(meshes);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    toast(
      msg === t("Nothing to export") ? msg : t("Could not send to the slicer: {error}", { error: msg }),
      "error",
    );
  }
}

/**
 * The parts as USDZ for AR: each with its colour and its material's sheen, moved parts where
 * they are shown, standing on the table in real size (see writeUsdz).
 */
export async function usdzFile(
  opts: { parts?: readonly string[]; posed?: boolean } = {},
): Promise<Uint8Array> {
  const ids = exportIds(opts.parts);
  if (!ids.length) throw new Error(t("Nothing to export"));

  const poses = opts.posed === false ? new Map<string, number[]>() : shownPoses(ids);
  const meshes = (await kernel.exportMeshes(ids)).map((mesh) =>
    poses.has(mesh.bodyId) ? motion.placeMesh(mesh, poses.get(mesh.bodyId)!) : mesh,
  );
  const doc = currentDoc();
  const colors = partColors(
    doc,
    meshes.map((mesh) => mesh.bodyId),
    usePrefs.getState().colorParts,
  );

  return writeUsdz(
    meshes.map((mesh) => {
      const look = partMaterial(doc, mesh.bodyId)?.look;

      return {
        positions: mesh.positions,
        indices: mesh.indices,
        normals: mesh.normals,
        name: partName(mesh.bodyId, doc.features),
        ...(colors.get(mesh.bodyId) ? { color: colors.get(mesh.bodyId)! } : {}),
        ...(look ? { metalness: look.metalness, roughness: look.roughness } : {}),
      };
    }),
  );
}

/**
 * The AR preview: on iPhone and iPad the parts stand on the table in real size (AR Quick Look);
 * on the Mac and in the browser, where there is no AR, the USDZ is saved to open on an iPhone or
 * iPad (AirDrop, Messages, Files all show it in AR).
 */
export async function viewInAr(): Promise<void> {
  const task = startTask(t("Preparing the AR view"));

  try {
    const data = await usdzFile();
    const name = `${baseName()}.usdz`;
    task.done();
    if (nativeApp) return await showInAr(name, data);

    download(name, data as BlobPart);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    toast(
      msg === t("Nothing to export")
        ? msg
        : t("{format} export failed: {error}", { format: "USDZ", error: msg }),
      "error",
    );
  } finally {
    task.done();
  }
}

/** Options of a robot export (MJCF/URDF); the menu uses none of them. */
export interface RobotExportOptions {
  /** Model and file name; default the project's name. */
  name?: string;
  /** A free joint for links that hang on nothing (a walking robot). Default true. */
  floating?: boolean;
  /** Grams per part, e.g. bought motors or printed parts with their infill; others by material. */
  masses?: Readonly<Record<string, number>>;
  /** Drive data by joint id (effort, velocity, kp, kv, armature, damping, friction). */
  actuators?: Readonly<Record<string, RobotActuator>>;
  /** "shapes" (default): one box, cylinder or sphere per part to collide with; "mesh": the triangles. */
  collision?: RobotCollision;
  /** Only these parts; default every part shown. */
  parts?: readonly string[];
  /** Parts to leave out as well. */
  exclude?: readonly string[];
}

/**
 * The design as a robot for simulation and robot learning: MJCF (MuJoCo, mjlab) and URDF with one
 * STL per part (see writeRobot). Parts held by fixed joints become one link, turning and sliding
 * joints become the robot's joints, each link gets its mass, centre of gravity and inertia, each
 * part a simple collision shape (box, cylinder or sphere) unless the meshes are asked for. Parts
 * without a material count as PLA. The parts at rest, the screen's tessellation (light meshes).
 */
export async function robotFiles(
  opts: RobotExportOptions = {},
): Promise<{ files: Record<string, Uint8Array>; links: RobotLink[]; warnings: string[] }> {
  await rebuildNow();

  const out = useApp.getState().output;
  const doc = currentDoc();
  const bodies = out?.report.bodies ?? [];
  if (!out || !bodies.length) throw new Error(t("Nothing to export"));

  const all = bodies.map((b) => b.id);
  const unknown = [...Object.keys(opts.masses ?? {}), ...(opts.exclude ?? [])].filter(
    (id) => !all.includes(id),
  );
  if (unknown.length) throw new Error(t("unknown part {id}", { id: unknown.join(", ") }));

  const ids = exportIds(opts.parts).filter((id) => !opts.exclude?.includes(id));
  if (!ids.length) throw new Error(t("Nothing to export"));

  const keep = new Set(ids);
  const left = new Set(all.filter((id) => !keep.has(id)));
  const meshes = new Map(out.meshes.map((mesh) => [mesh.bodyId, mesh]));
  const colors = partColors(doc, ids, true);
  const pla = materialById("pla")!;
  const warnings: string[] = [];
  const plain: string[] = [];
  const parts: RobotPart[] = [];

  for (const b of bodies) {
    const mesh = meshes.get(b.id);
    if (!keep.has(b.id) || !mesh || !Number.isFinite(b.volume) || b.volume <= 0) continue;

    const material = partMaterial(doc, b.id);
    if (!material && opts.masses?.[b.id] === undefined) plain.push(b.id);

    const mass = opts.masses?.[b.id] ?? massOf(b.volume, material ?? pla);
    const [lo, hi] = [b.bbox.min, b.bbox.max];
    const centroid = b.centroid ?? ([0, 1, 2].map((k) => (lo[k]! + hi[k]!) / 2) as [number, number, number]);
    // The kernel's moments are of the volume (mm⁵); without them, the box around the part.
    const [x, y, z] = [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]];
    const k = mass / b.volume;
    const m = b.inertia;
    const inertia: RobotPart["inertia"] = m
      ? [m[0] * k, m[1] * k, m[2] * k, m[3] * k, m[4] * k, m[5] * k]
      : [
          (mass * (y * y + z * z)) / 12,
          (mass * (x * x + z * z)) / 12,
          (mass * (x * x + y * y)) / 12,
          0,
          0,
          0,
        ];
    const color = colors.get(b.id);
    parts.push({
      id: b.id,
      name: partName(b.id, doc.features),
      mesh: { positions: mesh.positions, indices: mesh.indices },
      ...(color ? { color } : {}),
      mass,
      centroid,
      inertia,
    });
  }

  if (plain.length) {
    warnings.push(
      `${plain.length} parts have no material and count as PLA (${plain.slice(0, 6).join(", ")}${plain.length > 6 ? ", …" : ""})`,
    );
  }

  const hiddenOut = all.filter((id) => left.has(id)).length;
  if (hiddenOut && !opts.parts) warnings.push(`${hiddenOut} parts hidden or excluded, left out`);

  const { mech, problems } = currentMechanism();
  for (const [id, msg] of Object.entries(problems)) warnings.push(`joint ${id} left out: ${msg}`);

  const name = (opts.name ?? baseName()).replace(/[^\w\-]+/g, "_") || "robot";
  // Joints to a part left out go with it (carriers of cylindrical joints are no parts and stay).
  const joints = mech.joints.filter((j) => !left.has(j.a) && !left.has(j.b));
  const r = writeRobot(
    parts,
    joints.map((j) => ({
      id: j.id,
      type: j.type,
      a: j.a,
      b: j.b,
      origin: j.origin,
      axis: j.axis,
      ...(j.limits ? { limits: j.limits } : {}),
    })),
    mech.couplings
      .filter(
        (coupling) =>
          joints.some((j) => j.id === coupling.driver) && joints.some((j) => j.id === coupling.driven),
      )
      .map((coupling) => ({ driver: coupling.driver, driven: coupling.driven, ratio: coupling.ratio })),
    {
      name,
      ...(opts.floating !== undefined ? { floating: opts.floating } : {}),
      ...(opts.actuators ? { actuators: opts.actuators } : {}),
      ...(opts.collision ? { collision: opts.collision } : {}),
    },
  );

  return { files: r.files, links: r.links, warnings: [...warnings, ...r.warnings] };
}

/** The robot export from the menu: a zip with the MJCF, the URDF and the meshes. */
export async function exportRobot(): Promise<void> {
  const task = startTask(t("Preparing the robot for simulation"));

  try {
    const { files, links, warnings } = await robotFiles();
    task.done();
    download(`${baseName()} robot.zip`, writeZip(files) as BlobPart);

    const joints = links.filter((l) => l.joint).length;
    void showNotice({
      title: t("Robot exported: {links} links, {joints} joints", { links: links.length, joints }),
      message: `${t("The zip holds an MJCF file for MuJoCo and mjlab, a URDF for ROS and Isaac Sim, and one mesh per part. Masses come from the parts' materials; each part collides as a box, cylinder or sphere; joints without drive data are passive.")}${warnings.length ? `\n\n${warnings.join("\n")}` : ""}`,
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    toast(
      msg === t("Nothing to export")
        ? msg
        : t("{format} export failed: {error}", { format: "MJCF/URDF", error: msg }),
      "error",
    );
  } finally {
    task.done();
  }
}

export type MeshFormat = "stl" | "3mf" | "obj";

/** Parts for OBJ, with their names and colours, and scans with their pictures (unless switched off). */
function objParts(meshes: readonly BodyMesh[]): (ObjMesh & { image?: { data: Uint8Array; mime: string } })[] {
  const { doc } = useApp.getState();
  const colors = partColors(
    doc,
    meshes.map((mesh) => mesh.bodyId),
    usePrefs.getState().colorParts,
  );

  return meshes.map((mesh) => {
    const tex = exportTexture(doc.features, mesh);

    return {
      positions: mesh.positions,
      indices: mesh.indices,
      name: partName(mesh.bodyId, doc.features),
      ...(tex
        ? { uvs: tex.uvs, image: tex.image }
        : colors.get(mesh.bodyId)
          ? { color: colors.get(mesh.bodyId)! }
          : {}),
    };
  });
}

/**
 * The visible reference models (terrains from drone photos, scanned areas) as meshes in design
 * coordinates, with their pictures or vertex colours and their size correction.
 */
function surroundingMeshes(): (TexturedMesh & { name: string })[] {
  const doc = currentDoc();
  const views = sceneryOf(doc);

  return (doc.references ?? []).flatMap((reference) => {
    const view = views.find((v) => v.id === reference.id);
    if (reference.hidden || !view) return [];

    const pieces = readGlb(new Uint8Array(view.data));

    return pieces.map((m, k) => {
      if (reference.scale && reference.scale !== 1) {
        const p = new Float32Array(m.positions);
        for (let i = 0; i < p.length; i++) p[i] = p[i]! * reference.scale;
        m = { ...m, positions: p };
      }

      return { ...m, name: pieces.length > 1 ? `${reference.name} ${k + 1}` : reference.name };
    });
  });
}

/** The files of an OBJ export: the parts, and with `surroundings` the visible terrains and scans. */
export function objExport(
  name: string,
  meshes: readonly BodyMesh[],
  surroundings: boolean,
): Record<string, Uint8Array> {
  return objFiles(name, [...objParts(meshes), ...(surroundings ? surroundingMeshes() : [])]);
}

/**
 * Whether a 3MF carries materials, colours and filaments: `materials` if given, else the setting (default
 * off).
 */
export const threeMfMaterials = (materials?: boolean) => materials ?? usePrefs.getState().threeMfMaterials;

/**
 * The filaments a 3MF of these parts asks for, in slot order (material and colour); none without materials.
 */
export function filamentsOf(meshes: readonly BodyMesh[], materials?: boolean) {
  const doc = currentDoc();
  const colors = partColors(
    doc,
    meshes.map((mesh) => mesh.bodyId),
    usePrefs.getState().colorParts,
  );

  return filamentSlots(threeMfParts(doc, meshes, colors, threeMfMaterials(materials))).filaments;
}

/** After a 3MF with several filaments: which slot gets which material, to set up in the slicer. */
function tellFilaments(meshes: readonly BodyMesh[]): void {
  const filaments = filamentsOf(meshes);
  if (filaments.length < 2) return;

  const lines = filaments.map((filament, i) =>
    t("Filament {n}: {material} {color}", {
      n: i + 1,
      material: filament.material ?? t("any material"),
      color: filament.color,
    }),
  );
  void showNotice({
    title: t("{n} filaments assigned", { n: filaments.length }),
    message: `${lines.join("\n")}\n\n${t("Load these filaments in the slicer in this order; each part is already assigned to its filament.")}`,
  });
}

/** Parts as an STL, or a 3MF or OBJ with their names and colours (3MF: see threeMfMaterials). */
function meshFile(format: MeshFormat, meshes: BodyMesh[], materials?: boolean): Uint8Array {
  if (format === "stl") return writeStl(meshes);

  const { doc } = useApp.getState();
  const colors = partColors(
    doc,
    meshes.map((mesh) => mesh.bodyId),
    usePrefs.getState().colorParts,
  );
  if (format === "obj") return new TextEncoder().encode(writeObj(objParts(meshes)));

  return write3mf(threeMfParts(doc, meshes, colors, threeMfMaterials(materials)));
}

/**
 * Every variant exported at once, one file each in a zip ("holder-Pipe 25.stl", …). The kernel
 * builds each variant in turn; afterwards the design is built as it is again.
 */
export async function exportVariants(format: MeshFormat | "step"): Promise<void> {
  if (!(currentDoc().variants ?? []).length) return toast(t("This design has no variants"), "error");

  const task = startTask(t("Exporting {n} variants", { n: currentDoc().variants!.length }));

  try {
    download(
      `${baseName()}-${t("variants")}.zip`,
      writeZip(await variantFiles(format, (k, n) => task.update(k / n))) as BlobPart,
    );
  } catch (error) {
    toast(
      t("{format} export failed: {error}", {
        format: format.toUpperCase(),
        error: error instanceof Error ? error.message : String(error),
      }),
      "error",
    );
  } finally {
    task.done();
  }
}

/**
 * Every variant as a file of its own ("holder-Pipe 25.stl", …). The kernel builds each variant in
 * turn; afterwards the design is built as it is again.
 */
export async function variantFiles(
  format: MeshFormat | "step",
  progress?: (k: number, n: number) => void,
  parts?: readonly string[],
  materials?: boolean,
): Promise<Record<string, Uint8Array>> {
  const doc = currentDoc();
  const variants = doc.variants ?? [];
  if (!variants.length) throw new Error(t("This design has no variants"));

  const safe = (s: string) => s.replace(/[\\/:*?"<>|]+/g, "-").trim();
  const files: Record<string, Uint8Array> = {};
  holdRebuilds(true);

  try {
    for (const [k, variant] of variants.entries()) {
      progress?.(k, variants.length);

      // A rebuild the app had already asked for (the edit just before) may overtake this one: build it again.
      const build = () => kernel.rebuild({ ...designOf(doc), variant: variant.name }, { props: false });
      const out = await build().catch((e: unknown) =>
        e instanceof SupersededError ? build() : Promise.reject(e),
      );
      const failed = out.report.features.find((status) => status.status === "error");

      if (failed) {
        throw new Error(
          t("variant “{name}” does not build: {error}", { name: variant.name, error: failed.message ?? "" }),
        );
      }

      const hidden = useApp.getState().hidden;
      const shown = out.report.bodies
        .map((b) => b.id)
        .filter((id) => (parts ? parts.includes(id) : !hidden.has(id)));
      const ids = shown;
      const file = `${safe(baseName())}-${safe(variant.name)}.${format}`;

      if (format === "obj") {
        const obj = objExport(
          `${safe(baseName())}-${safe(variant.name)}`,
          await kernel.exportMeshes(ids),
          false,
        );
        Object.assign(files, obj);
      } else {
        files[file] =
          format === "step"
            ? await kernel.exportStep(
                ids,
                stepParts().filter((p) => ids.includes(p.id)),
              )
            : meshFile(format, await kernel.exportMeshes(ids), materials);
      }
    }

    return files;
  } finally {
    holdRebuilds(false);
    scheduleRebuild();
  }
}

/** Each part's name and colour for STEP, so other CAD tools show the parts list and colours. */
export function stepParts(): { id: string; name: string; color?: string }[] {
  const { doc, output } = useApp.getState();
  const ids = output?.report.bodies.map((b) => b.id) ?? [];
  const colors = partColors(doc, ids, true);

  return ids.map((id) => ({
    id,
    name: partName(id, doc.features),
    ...(colors.get(id) ? { color: colors.get(id)! } : {}),
  }));
}

/**
 * A STEP file of the parts (default: the ones not hidden), moved parts where they are shown unless `posed` is
 * false.
 */
export async function stepFile(
  opts: { parts?: readonly string[]; posed?: boolean } = {},
): Promise<{ data: Uint8Array; moved: boolean }> {
  const ids = exportIds(opts.parts);
  const poses = opts.posed === false ? new Map<string, number[]>() : shownPoses(ids);
  const data = await kernel.exportStep(
    ids,
    stepParts()
      .filter((p) => ids.includes(p.id))
      .map((p) => (poses.has(p.id) ? { ...p, pose: poses.get(p.id)! } : p)),
  );

  return { data, moved: poses.size > 0 };
}

export async function exportStep(): Promise<void> {
  try {
    const { data, moved } = await stepFile();
    if (moved) toast(t("Exported as shown: moved parts are where they are now"), "info");

    download(`${baseName()}.step`, data as BlobPart);

    if (currentDoc().features.some((feature) => feature.op === "lithophane" && !feature.suppressed)) {
      toast(
        t("STEP keeps the smooth plate: the lithophane's picture comes along in STL, 3MF and OBJ"),
        "info",
      );
    }
  } catch (error) {
    toast(
      t("{format} export failed: {error}", {
        format: "STEP",
        error: error instanceof Error ? error.message : String(error),
      }),
      "error",
    );
  }
}

/** Curves of a sketch (excluding construction geometry) for laser/plotter formats. */
export function sketchCurves(sketchId: string): Curve2[] {
  const sketchView = useApp
    .getState()
    .output?.report.sketches.find((sketchView) => sketchView.id === sketchId);

  return (
    (sketchView?.curves ?? [])
      .filter((curve) => !curve.construction)
      // Splines go out as the fine polyline of their samples (finer where they bend).
      .flatMap((curve): Curve2[] =>
        curve.kind === "spline"
          ? (curve.fine ?? curve.pts)
              .slice(1)
              .map((b, k) => ({ kind: "line", a: (curve.fine ?? curve.pts)[k]!, b }))
          : [
              curve.kind === "line"
                ? { kind: "line", a: curve.a, b: curve.b }
                : curve.kind === "circle"
                  ? { kind: "circle", center: curve.center, radius: curve.radius }
                  : { kind: "arc", center: curve.center, radius: curve.radius, a0: curve.a0, a1: curve.a1 },
            ],
      )
  );
}

export function exportSketch(sketchId: string, format: "dxf" | "svg"): void {
  const curves = sketchCurves(sketchId);
  if (!curves.length) return toast(t("The sketch has no geometry"), "error");
  if (format === "dxf") download(`${baseName()}-${sketchId}.dxf`, writeDxf(curves));
  else download(`${baseName()}-${sketchId}.svg`, writeSvg(curves));
}

export function saveFile(): void {
  download(`${baseName()}.meercad`, documentText(currentDoc()));
}

/**
 * The design in a .meercad file's text. A design some scripts write wrapped as {name, document}
 * comes in too, and what an empty design has may be left out. Throws when it is not a valid file.
 */
export function readDesignFile(text: string): { doc: MeercadDocument; name?: string } {
  let json: unknown;

  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new Error(t("Not a valid meerCAD file: {error}", { error: (error as Error).message }));
  }

  const inner =
    json && typeof json === "object" && !("format" in json) && "document" in json
      ? (json as { name?: unknown; document: unknown })
      : null;
  const raw = inner ? inner.document : json;
  const v = validateDocument(raw && typeof raw === "object" ? { params: {}, rollback: null, ...raw } : raw);
  if (!v.ok) throw new Error(t("Not a valid meerCAD file: {error}", { error: String(v.errors[0]) }));

  return {
    doc: v.value,
    ...(inner && typeof inner.name === "string" && inner.name ? { name: inner.name } : {}),
  };
}

/** A version's name as part of a file name. */
const fileSafe = (name: string) => name.replace(/[/\\:*?"<>|]+/g, "-").trim() || "version";

/**
 * Saves a version as a project file of its own, to a place the user picks (a save dialog on the
 * Mac, the share sheet on the iPad: "Save to Files"). Any meerCAD opens the file as a project, and
 * "From file…" in Versions brings it back in as a version.
 */
export function saveVersionFile(name: string): void {
  try {
    download(
      `${baseName()} - ${fileSafe(name)}.meercad`,
      JSON.stringify(versionFile(currentDoc(), name), null, 2),
    );
  } catch (error) {
    toast((error as Error).message, "error");
  }
}

/**
 * Brings a .meercad file in as versions of the open design, which itself stays as it is: the
 * versions saved in the file (a whole project backed up), then the design the file holds (a
 * version saved as a file), unless one of its versions is that design already. Names already
 * taken get a number. Returns the names of the new versions (none when nothing came in).
 */
export async function importVersionFile(file?: File | null): Promise<string[]> {
  file ??= await pickFile(".meercad,.json");
  if (!file) return [];

  let read: { doc: MeercadDocument; name?: string };

  try {
    read = readDesignFile(await file.text());
  } catch (error) {
    toast((error as Error).message, "error");

    return [];
  }

  const from = read.doc;
  const ops: DocOp[] = [];
  let doc = currentDoc();

  const add = (name: string, at: number, design: MeercadDocument) => {
    // A backup brought in twice adds nothing: a version of that name holding that design is there.
    const held = doc.versions?.find((version) => version.name === name);
    if (held && unchanged(versionChanges(held.state, design))) return;

    const op: DocOp = { type: "save_version", name: freeVersionName(doc, name), at, doc: designOf(design) };
    doc = applyOp(doc, op);
    ops.push(op);
  };

  try {
    for (const version of from.versions ?? []) add(version.name, version.at, restored(from, version));

    const same = (from.versions ?? []).some((version) => unchanged(versionChanges(version.state, from)));

    if (!same) {
      // A file saved from Versions is named "<project> - <version>": the version's name is the rest.
      const base = file.name.replace(/\.\w+$/, "");
      const prefix = `${baseName()} - `;
      add(
        read.name ??
          (base.startsWith(prefix) && base.length > prefix.length ? base.slice(prefix.length) : base),
        file.lastModified || Date.now(),
        from,
      );
    }
  } catch (error) {
    toast(
      t("Could not bring in {name}: {error}", { name: file.name, error: (error as Error).message }),
      "error",
    );

    return [];
  }

  if (!ops.length) {
    toast(t("Every version in {name} is here already", { name: file.name }), "info");

    return [];
  }

  if (!apply(...ops)) return [];

  return ops.map((op) => (op as { name: string }).name);
}

const unchanged = (c: { added: string[]; changed: string[]; removed: string[]; other: boolean }) =>
  !c.added.length && !c.changed.length && !c.removed.length && !c.other;

function pickFile(accept: string): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = accept;
    input.onchange = () => resolve(input.files?.[0] ?? null);
    input.click();
  });
}

function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));

  return btoa(s);
}

/** Opens a file picker; STEP/STL become import features, DXF/SVG a new sketch, .meercad a project. */
/** File types Import accepts: projects, CAD (STEP), meshes (STL, 3MF, OBJ) and 2D drawings (DXF, SVG). */
export const IMPORT_TYPES = ".step,.stp,.stl,.3mf,.obj,.dxf,.svg,.meercad,.json";

/**
 * Imports a file. In an open design it is added to that design; on the project overview it starts
 * a new design named after the file. Meshes become solid bodies; a failed import says why.
 */
/** Imports a file into the open design (or a new one); true when it came in without errors. */
export async function importFile(
  file?: File | null,
  opts: {
    seeThrough?: boolean;
    texture?: MeshTexture;
    detail?: MeshDetail;
    lightened?: (l: { name: string; from: number; to: number }[]) => void;
  } = {},
): Promise<boolean> {
  file ??= await pickFile(IMPORT_TYPES);
  if (!file) return false;

  const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
  const base = file.name.replace(/\.\w+$/, "");

  if (ext === "meercad" || ext === "json") {
    let read: { doc: MeercadDocument; name?: string };

    try {
      read = readDesignFile(await file.text());
    } catch (error) {
      toast((error as Error).message, "error");

      return false;
    }

    await flushSave();
    await newProject(read.doc, read.name ?? base);

    return true;
  }

  if (!["step", "stp", "stl", "3mf", "obj", "dxf", "svg"].includes(ext)) {
    toast(t("Unsupported file type .{ext}", { ext }), "error");

    return false;
  }

  if (file.size > 40 * 1024 * 1024) {
    toast(t("File is larger than 40 MB"), "error");

    return false;
  }

  // Build the features first, so a file that cannot be read starts no empty design.
  let features: Feature[];
  const reading = startTask(t("Reading {name}", { name: file.name }));

  try {
    const read = await importFeatures(file, ext, opts.detail ?? "ask");
    features = read.features;

    if (read.lightened.length) {
      const [from, to] = read.lightened.reduce(([a, b], l) => [a + l.from, b + l.to], [0, 0]);
      toast(
        t("{name} is very fine: {from} triangles made {to} so it imports quickly", {
          name: file.name,
          from: from.toLocaleString(),
          to: to.toLocaleString(),
        }),
      );
      opts.lightened?.(read.lightened);
    }
  } catch (error) {
    toast(
      t("Could not import {name}: {error}", {
        name: file.name,
        error: error instanceof Error ? error.message : String(error),
      }),
      "error",
    );

    return false;
  } finally {
    reading.done();
  }

  if (useApp.getState().screen !== "editor" || !useApp.getState().project) {
    await newProject(emptyDocument(), base);
  }

  // A scan's picture goes onto its mesh (one mesh per file, so it is the first import).
  const mesh = features.find((feature) => feature.op === "import" && feature.format === "stl");
  if (opts.texture && mesh?.op === "import") mesh.texture = opts.texture;

  const doc = currentDoc();
  let n = 0;

  for (const feature of features) {
    feature.id = nextFeatureId(
      { ...doc, features: [...doc.features, ...features.slice(0, n++)] },
      feature.op === "sketch" ? "sketch" : "import",
    );
  }

  const add = { type: "add_features" as const, features };
  // A part to model against (a scan) comes in see-through, in the same step.
  const meshes = opts.seeThrough
    ? features.filter((feature) => feature.op === "import").map((feature) => feature.id)
    : [];

  if (
    !(meshes.length
      ? apply({ type: "replace", doc: seeThroughDoc(applyOp(doc, add), meshes, true) })
      : apply(add))
  ) {
    return false;
  }

  const sketch = features.find((feature) => feature.op === "sketch");

  if (sketch) {
    openSketch(sketch.id);

    return true;
  }

  toast(t("Importing {name}…", { name: file.name }));

  const out = await rebuildNow().catch(() => null);
  const failed =
    out?.report.features.filter(
      (status) => features.some((feature) => feature.id === status.id) && status.status === "error",
    ) ?? [];

  if (failed.length) {
    toast(
      t("Import of {name} failed: {error}", {
        name: file.name,
        error: failed[0]!.message ?? t("unknown error"),
      }),
      "error",
    );
  }

  return !!out && !failed.length;
}

/**
 * What to do with meshes finer than the import budget: ask (in the app), keep every triangle, or
 * make them lighter without asking (the assistant, where nobody can answer).
 */
export type MeshDetail = "ask" | "full" | "light";

/** Whether to make meshes of `triangles` together lighter, asking when `detail` says so. */
export async function lighten(triangles: number, detail: MeshDetail): Promise<boolean> {
  if (detail !== "ask") return detail === "light";

  const minutes = Math.max(1, Math.round((triangles * TRIANGLE_MS) / 60_000));

  return askConfirm({
    title: t("Very fine mesh"),
    message: t(
      "The file has {count} triangles; importing them all takes about {minutes} min. Made lighter (at most {budget} triangles) it takes well under a minute and is still fine enough to print.",
      { count: triangles.toLocaleString(), minutes, budget: IMPORT_TRIANGLES.toLocaleString() },
    ),
    confirmLabel: t("Make lighter"),
    cancelLabel: t("Keep everything"),
  });
}

async function importFeatures(
  file: File,
  ext: string,
  detail: MeshDetail,
): Promise<{ features: Feature[]; lightened: { name: string; from: number; to: number }[] }> {
  // STEP assemblies come in as one part per solid.
  const imp = (fileName: string, format: "step" | "stl", bytes: Uint8Array): Feature => ({
    id: "",
    op: "import",
    format,
    fileName,
    data: toBase64(bytes),
    ...(format === "step" ? { split: true } : {}),
  });
  const only = (features: Feature[]) => ({ features, lightened: [] });

  if (ext === "step" || ext === "stp") {
    return only([imp(file.name, "step", new Uint8Array(await file.arrayBuffer()))]);
  }

  // Meshes go in as STL, one body per object on the build plate (3MF), very fine ones made lighter.
  const meshes = async (named: { name: string; mesh: TriangleMesh; bytes?: Uint8Array }[]) => {
    const triangles = named.reduce((n, m) => n + m.mesh.indices.length / 3, 0);
    const fit =
      triangles > IMPORT_TRIANGLES && (await lighten(triangles, detail))
        ? withinBudget(named.map((n) => n.mesh))
        : { meshes: named.map((n) => n.mesh), lightened: [] };
    const changed = new Set(fit.lightened.map((l) => l.index));

    return {
      features: named.map((n, i) =>
        imp(n.name, "stl", !changed.has(i) && n.bytes ? n.bytes : writeStl([fit.meshes[i]!])),
      ),
      lightened: fit.lightened.map((l) => ({ name: named[l.index]!.name, from: l.from, to: l.to })),
    };
  };

  if (ext === "stl") {
    const bytes = new Uint8Array(await file.arrayBuffer());

    return meshes([{ name: file.name, mesh: parseStl(bytes), bytes }]);
  }

  if (ext === "3mf") {
    const read = read3mf(new Uint8Array(await file.arrayBuffer()));

    return meshes(
      read.map((m) => ({ name: read.length > 1 ? `${file.name} › ${m.name}` : file.name, mesh: m })),
    );
  }

  if (ext === "obj") return meshes([{ name: file.name, mesh: readObj(await file.text()) }]);

  const text = await file.text();
  const curves = ext === "dxf" ? readDxf(text) : readSvg(text);
  if (!curves.length) throw new Error(t("no supported geometry found in the file"));

  const { entities, constraints } = curvesToSketch(curves);

  return only([
    { id: "", op: "sketch", name: file.name, plane: { ref: "origin.XY" }, entities, constraints },
  ]);
}

/** Converts free curves to sketch entities, sharing points at coincident endpoints. */
export function curvesToSketch(curves: Curve2[]): {
  entities: SketchEntity[];
  constraints: SketchConstraint[];
} {
  const entities: SketchEntity[] = [];
  const pts: { id: string; x: number; y: number }[] = [];
  let n = 0;
  const scale = Math.max(
    1,
    ...curves.flatMap((c) => (c.kind === "line" ? [...c.a, ...c.b] : [...c.center])).map(Math.abs),
  );
  const tol = scale * 1e-6;

  const point = (x: number, y: number, shared = true) => {
    if (shared) {
      const hit = pts.find((p) => Math.hypot(p.x - x, p.y - y) < tol);
      if (hit) return hit.id;
    }

    const id = `p${++n}`;
    pts.push({ id, x, y });
    entities.push({ id, type: "point", x, y });

    return id;
  };

  let k = 0;

  for (const c of curves) {
    if (c.kind === "line") {
      if (Math.hypot(c.b[0] - c.a[0], c.b[1] - c.a[1]) < tol) continue;

      entities.push({ id: `l${++k}`, type: "line", p1: point(...c.a), p2: point(...c.b) });
    } else if (c.kind === "circle") {
      entities.push({ id: `c${++k}`, type: "circle", center: point(...c.center, false), radius: c.radius });
    } else {
      const s = point(c.center[0] + c.radius * Math.cos(c.a0), c.center[1] + c.radius * Math.sin(c.a0));
      const e = point(c.center[0] + c.radius * Math.cos(c.a1), c.center[1] + c.radius * Math.sin(c.a1));
      entities.push({ id: `a${++k}`, type: "arc", center: point(...c.center, false), start: s, end: e });
    }
  }

  return { entities, constraints: [] };
}

/**
 * Basic SVG import: line, rect (rounded too), circle, ellipse, polyline, polygon and paths (curves become
 * polylines).
 */
export function readSvg(text: string): Curve2[] {
  const doc = new DOMParser().parseFromString(text, "image/svg+xml");
  const svg = doc.querySelector("svg");
  if (!svg) return [];

  const vb = (svg.getAttribute("viewBox") ?? "").split(/[\s,]+/).map(Number);
  const width = svg.getAttribute("width") ?? "";
  const unitScale = (() => {
    const match = /^([\d.]+)\s*(mm|cm|in|px)?$/.exec(width);

    if (match && vb.length === 4 && vb[2]) {
      const mm =
        Number(match[1]) * ({ mm: 1, cm: 10, in: 25.4, px: 25.4 / 96 }[match[2] ?? "px"] ?? 25.4 / 96);

      return mm / vb[2];
    }

    return 25.4 / 96;
  })();
  const out: Curve2[] = [];
  const P = (x: number, y: number): [number, number] => [x * unitScale, -y * unitScale];
  const num = (element: Element, a: string) => Number(element.getAttribute(a) ?? 0);

  const poly = (pts: [number, number][], closed: boolean) => {
    for (let i = 0; i + 1 < pts.length; i++) {
      out.push({ kind: "line", a: P(...pts[i]!), b: P(...pts[i + 1]!) });
    }

    if (closed && pts.length > 2) out.push({ kind: "line", a: P(...pts.at(-1)!), b: P(...pts[0]!) });
  };

  for (const element of svg.querySelectorAll("line,rect,circle,ellipse,polyline,polygon,path")) {
    switch (element.tagName.toLowerCase()) {
      case "line":
        out.push({
          kind: "line",
          a: P(num(element, "x1"), num(element, "y1")),
          b: P(num(element, "x2"), num(element, "y2")),
        });
        break;
      case "rect": {
        const [x, y, w, h] = [
          num(element, "x"),
          num(element, "y"),
          num(element, "width"),
          num(element, "height"),
        ];
        // Rounded corners: rx and ry, either standing for both, at most half the side.
        const has = (a: string) => element.hasAttribute(a) && element.getAttribute(a) !== "auto";
        let [rx, ry] = [has("rx") ? num(element, "rx") : NaN, has("ry") ? num(element, "ry") : NaN];
        if (Number.isNaN(rx)) rx = Number.isNaN(ry) ? 0 : ry;
        if (Number.isNaN(ry)) ry = rx;

        [rx, ry] = [Math.min(Math.abs(rx), w / 2), Math.min(Math.abs(ry), h / 2)];

        if (!rx || !ry) {
          poly(
            [
              [x, y],
              [x + w, y],
              [x + w, y + h],
              [x, y + h],
            ],
            true,
          );
          break;
        }

        const pts: [number, number][] = [[x + rx, y]];

        const corner = (to: [number, number], next: [number, number]) => {
          pts.push(to, ...arcPoints(to, next, rx, ry, 0, false, true));
        };

        corner([x + w - rx, y], [x + w, y + ry]);
        corner([x + w, y + h - ry], [x + w - rx, y + h]);
        corner([x + rx, y + h], [x, y + h - ry]);
        corner([x, y + ry], [x + rx, y]);
        // The last corner ends where the outline began.
        pts.pop();
        poly(
          pts.filter((p, k) => k === 0 || p[0] !== pts[k - 1]![0] || p[1] !== pts[k - 1]![1]),
          true,
        );
        break;
      }
      case "ellipse": {
        const [cx, cy, rx, ry] = [
          num(element, "cx"),
          num(element, "cy"),
          num(element, "rx"),
          num(element, "ry"),
        ];

        if (rx === ry) {
          out.push({ kind: "circle", center: P(cx, cy), radius: rx * unitScale });
        } else {
          poly(
            Array.from({ length: 96 }, (_, k): [number, number] => [
              cx + rx * Math.cos((k * Math.PI) / 48),
              cy + ry * Math.sin((k * Math.PI) / 48),
            ]),
            true,
          );
        }

        break;
      }
      case "circle": {
        const c = P(num(element, "cx"), num(element, "cy"));
        out.push({ kind: "circle", center: c, radius: num(element, "r") * unitScale });
        break;
      }
      case "polyline":
      case "polygon": {
        const ns = (element.getAttribute("points") ?? "")
          .trim()
          .split(/[\s,]+/)
          .map(Number);
        const pts: [number, number][] = [];
        for (let i = 0; i + 1 < ns.length; i += 2) pts.push([ns[i]!, ns[i + 1]!]);
        poly(pts, element.tagName.toLowerCase() === "polygon");
        break;
      }
      case "path":
        for (const sub of pathPolylines(element.getAttribute("d") ?? "")) poly(sub.pts, sub.closed);
        break;
    }
  }

  return out;
}

function pathPolylines(d: string): { pts: [number, number][]; closed: boolean }[] {
  const tokens = d.match(/[a-zA-Z]|-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/g) ?? [];
  const subs: { pts: [number, number][]; closed: boolean }[] = [];
  let cur: [number, number] = [0, 0];
  let start: [number, number] = [0, 0];
  let pts: [number, number][] = [];
  let cmd = "";
  let i = 0;
  const n = () => Number(tokens[i++]);

  const flush = (closed: boolean) => {
    if (pts.length > 1) subs.push({ pts, closed });

    pts = [];
  };

  // The last control point of a cubic (C, S) or quadratic (Q, T) curve: S and T mirror it.
  let lastCubic: [number, number] | null = null;
  let lastQuad: [number, number] | null = null;
  const mirror = (c: [number, number] | null): [number, number] =>
    c ? [2 * cur[0] - c[0], 2 * cur[1] - c[1]] : cur;

  const bezier = (ctrl: [number, number][], to: [number, number]) => {
    const all = [cur, ...ctrl, to];

    for (let s = 1; s <= 12; s++) {
      const t = s / 12;
      let layer = all;

      while (layer.length > 1) {
        layer = layer
          .slice(1)
          .map(
            (p, k) =>
              [layer[k]![0] + (p[0] - layer[k]![0]) * t, layer[k]![1] + (p[1] - layer[k]![1]) * t] as [
                number,
                number,
              ],
          );
      }

      pts.push(layer[0]!);
    }

    cur = to;
  };

  while (i < tokens.length) {
    if (/[a-zA-Z]/.test(tokens[i]!)) cmd = tokens[i++]!;

    const rel = cmd === cmd.toLowerCase();
    const at = (x: number, y: number): [number, number] => (rel ? [cur[0] + x, cur[1] + y] : [x, y]);
    const up = cmd.toUpperCase();
    // A drawing command right after Z starts again where that outline began.
    if (up !== "M" && up !== "Z" && !pts.length) pts = [cur];

    const [cubic, quad] = [lastCubic, lastQuad];
    lastCubic = lastQuad = null;

    switch (up) {
      case "M":
        flush(false);
        cur = at(n(), n());
        start = cur;
        pts = [cur];
        cmd = rel ? "l" : "L";
        break;
      case "L":
        cur = at(n(), n());
        pts.push(cur);
        break;
      case "H":
        cur = [rel ? cur[0] + n() : n(), cur[1]];
        pts.push(cur);
        break;
      case "V":
        cur = [cur[0], rel ? cur[1] + n() : n()];
        pts.push(cur);
        break;
      case "C": {
        const c1 = at(n(), n());
        const c2 = at(n(), n());
        bezier([c1, c2], at(n(), n()));
        lastCubic = c2;
        break;
      }
      case "S": {
        const c1 = mirror(cubic);
        const c2 = at(n(), n());
        bezier([c1, c2], at(n(), n()));
        lastCubic = c2;
        break;
      }
      case "Q": {
        const c = at(n(), n());
        bezier([c], at(n(), n()));
        lastQuad = c;
        break;
      }
      case "T": {
        const c = mirror(quad);
        bezier([c], at(n(), n()));
        lastQuad = c;
        break;
      }
      case "A": {
        const [rx, ry, rot, large, sweep] = [n(), n(), n(), n(), n()];
        const to = at(n(), n());
        pts.push(...arcPoints(cur, to, rx, ry, rot, large !== 0, sweep !== 0));
        cur = to;
        break;
      }
      case "Z":
        if (pts.length) pts.push(start);

        cur = start;
        flush(false);
        break;
      default:
        i++;
    }
  }

  flush(false);

  return subs;
}

/**
 * Points along an SVG elliptical arc from `a` to `b` (the path's A command, SVG 1.1 F.6.5), the
 * start left out: radii too small to reach are scaled up, as the spec says; zero radii are a line.
 */
export function arcPoints(
  a: [number, number],
  b: [number, number],
  rx: number,
  ry: number,
  rotDeg: number,
  large: boolean,
  sweep: boolean,
): [number, number][] {
  rx = Math.abs(rx);
  ry = Math.abs(ry);
  if (!rx || !ry || (a[0] === b[0] && a[1] === b[1])) return [b];

  const phi = (rotDeg * Math.PI) / 180;
  const [cos, sin] = [Math.cos(phi), Math.sin(phi)];
  const [dx, dy] = [(a[0] - b[0]) / 2, (a[1] - b[1]) / 2];
  const x1 = cos * dx + sin * dy;
  const y1 = -sin * dx + cos * dy;
  const lam = (x1 * x1) / (rx * rx) + (y1 * y1) / (ry * ry);
  if (lam > 1) [rx, ry] = [rx * Math.sqrt(lam), ry * Math.sqrt(lam)];

  const num = rx * rx * ry * ry - rx * rx * y1 * y1 - ry * ry * x1 * x1;
  const den = rx * rx * y1 * y1 + ry * ry * x1 * x1;
  const k = (large === sweep ? -1 : 1) * Math.sqrt(Math.max(0, num / den));
  const cx1 = (k * rx * y1) / ry;
  const cy1 = (-k * ry * x1) / rx;
  const cx = cos * cx1 - sin * cy1 + (a[0] + b[0]) / 2;
  const cy = sin * cx1 + cos * cy1 + (a[1] + b[1]) / 2;
  const angle = (ux: number, uy: number) => Math.atan2(uy, ux);
  const t0 = angle((x1 - cx1) / rx, (y1 - cy1) / ry);
  let dt = angle((-x1 - cx1) / rx, (-y1 - cy1) / ry) - t0;
  if (sweep && dt < 0) dt += 2 * Math.PI;
  if (!sweep && dt > 0) dt -= 2 * Math.PI;

  const steps = Math.max(4, Math.ceil(Math.abs(dt) / (Math.PI / 32)));
  const out: [number, number][] = [];

  for (let s = 1; s < steps; s++) {
    const t = t0 + (dt * s) / steps;
    const [ex, ey] = [rx * Math.cos(t), ry * Math.sin(t)];
    out.push([cos * ex - sin * ey + cx, sin * ex + cos * ey + cy]);
  }

  out.push(b);

  return out;
}
