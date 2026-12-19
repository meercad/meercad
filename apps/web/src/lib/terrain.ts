/**
 * Reference models of an area (a scanned area or room, or a terrain kept in an older design): a
 * textured GLB in millimetres, shown with the design but not built into parts. Building terrains from
 * drone photos and setting parts onto them left the app for the App Store start; designs that hold
 * such a terrain still open and show it.
 */
import { nextFeatureId } from "@meercad/model";
import type { Feature, MeercadDocument, ReferenceModel } from "@meercad/schema";
import type { SceneryView } from "@meercad/viewport";
import { apply, currentDoc, startSketch, toast, useApp } from "../store";
import type { TerrainResult } from "./persistence";
import { t } from "./i18n";

export function addTerrain(r: TerrainResult & { folder: string }, bytes: Uint8Array): void {
  const doc = useApp.getState().doc;
  const used = new Set(doc.references?.map((x) => x.id));
  let n = 1;
  while (used.has(`rf${n}`)) n++;

  let data = "";

  for (let i = 0; i < bytes.length; i += 0x8000) {
    data += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }

  // A drone's own folder names say nothing ("DCIM", "100MEDIA"); a folder the user named does.
  const generic =
    !r.folder || /^(images?|photos?|fotos?|bilder|dcim|\d{3}[a-z_]*media.*|dji.*)$/i.test(r.folder);
  const stamp = new Date().toLocaleString(undefined, {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
  const reference: ReferenceModel = {
    id: `rf${n}`,
    name: generic ? t("Area {when}", { when: stamp }) : r.folder,
    format: "glb",
    data: btoa(data),
    ...(r.geo ? { geo: { lat: r.geo.lat, lon: r.geo.lon, alt: r.geo.alt } } : {}),
  };
  if (!apply({ type: "set_reference", reference })) return;

  const size = r.size.map((v) => (v / 1000).toFixed(v >= 10_000 ? 0 : 1)).join(" × ");
  toast(
    r.measured
      ? t("Area scanned: {size} m, true size. Long-press it to mark or measure.", { size })
      : r.geo
        ? t("{photos} photos → {size} m, placed by GPS (±{error} m)", {
            photos: r.photos,
            size,
            error: r.geo.error.toFixed(1),
          })
        : t("{photos} photos → model without GPS: its size is not to scale", { photos: r.photos }),
  );
}

const decoded = new Map<string, ArrayBuffer>();

/** The design's reference models as the viewport takes them (each file decoded once). */
export function sceneryOf(doc: MeercadDocument): SceneryView[] {
  const list = doc.references ?? [];

  for (const key of decoded.keys()) {
    if (!list.some((reference) => reference.data === key)) decoded.delete(key);
  }

  return list.map((reference) => {
    let data = decoded.get(reference.data);

    if (!data) {
      const raw = atob(reference.data);
      const bytes = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
      decoded.set(reference.data, (data = bytes.buffer));
    }

    return {
      id: reference.id,
      data,
      ...(reference.hidden ? { hidden: true } : {}),
      ...(reference.scale ? { scale: reference.scale } : {}),
    };
  });
}

// ---------------------------------------------------------------- designing on the terrain

/** Whether the design has a reference model shown, so parts can be set onto it. */
export const hasTerrain = (): boolean =>
  (useApp.getState().doc.references ?? []).some((reference) => !reference.hidden);

/**
 * Starts a sketch on a level plane at the height of a point on the terrain: an outline drawn there
 * and extruded up stands on the ground at that spot.
 */
export function sketchOnTerrain(point: readonly [number, number, number]): void {
  const doc = currentDoc();
  const id = nextFeatureId(doc, "plane");
  const z = Math.round(point[2] * 10) / 10;

  if (
    !apply({
      type: "add_features",
      features: [
        {
          id,
          op: "plane",
          name: t("Ground at {z} m", { z: (z / 1000).toFixed(2) }),
          base: { ref: "origin.XY" },
          offset: z,
        } as Feature,
      ],
    })
  ) {
    return;
  }

  useApp.setState({ pickingSketchPlane: false });
  startSketch({ ref: id });
}
