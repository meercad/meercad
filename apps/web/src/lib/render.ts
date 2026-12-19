/**
 * Pictures and videos of the model for assistants (MCP) and for sharing: framed from any
 * direction, zoomed onto parts, cut open, with parts or faces highlighted.
 */
import { resolveFaces } from "@meercad/naming";
import type { FaceSelector } from "@meercad/schema";
import type { Pick, StandardView } from "@meercad/viewport";
import { getViewport, useApp } from "../store";
import { partsNamed } from "./partNames";
import { meshTopology } from "./topology";

type V3 = [number, number, number];

export interface Shot {
  width?: number;
  height?: number;
  view?: StandardView;
  /**
   * Where the camera is, seen from the model ([-1, -1, 0.6]: front-left above), instead of a standard view.
   */
  direction?: V3;
  /** Parts to frame (zoom onto); `isolate` hides all others. */
  focus?: string[];
  isolate?: boolean;
  /** Cut the model open: a plane through the origin offset along its normal; the cut shows red. */
  section?: { normal: V3; offset?: number };
  highlight?: { parts?: string[]; faces?: FaceSelector[] };
  /** Materials in studio light with a soft shadow, no edges (a presentable picture). */
  rendered?: boolean;
  /** A fixed region to frame (world mm), the same for every picture: frames of a series line up. */
  box?: { min: V3; max: V3 };
}

const HIGHLIGHT = "#ff8a3d";

function viewport() {
  const viewport = getViewport();
  if (!viewport) throw new Error("viewport not ready");

  return viewport;
}

/** Face picks for selectors, to paint them as selected. */
function facePicks(selectors: readonly FaceSelector[]): Pick[] {
  const meshes = useApp.getState().output?.meshes ?? [];
  const topos = meshes.map(meshTopology);
  const picks: Pick[] = [];

  for (const sel of selectors) {
    for (const faceRef of resolveFaces(sel, topos)) {
      const mesh = meshes.find((x) => x.bodyId === faceRef.body)!;

      for (const face of faceRef.faces) {
        picks.push({
          kind: "face",
          bodyId: faceRef.body,
          face,
          tags: mesh.faceTags[face] ?? [],
          point: [0, 0, 0],
          normal: null,
        });
      }
    }
  }

  if (selectors.length && !picks.length) throw new Error("no face matches the highlight selectors");

  return picks;
}

/** The shot with folder names in focus and highlight turned into their parts (see partsNamed). */
function resolveShot(shot: Shot): Shot {
  const state = useApp.getState();
  const ids = state.output?.report.bodies.map((b) => b.id) ?? [];
  const groups = state.doc.partGroups ?? [];

  return {
    ...shot,
    ...(shot.focus ? { focus: partsNamed(shot.focus, ids, groups) } : {}),
    ...(shot.highlight?.parts
      ? { highlight: { ...shot.highlight, parts: partsNamed(shot.highlight.parts, ids, groups) } }
      : {}),
  };
}

function renderOptions(shot: Shot, box?: { min: V3; max: V3 }) {
  const s = resolveShot(shot);

  return {
    width: Math.round(s.width ?? 800),
    height: Math.round(s.height ?? 600),
    ...(s.view ? { view: s.view } : {}),
    ...(s.direction ? { direction: s.direction } : {}),
    ...(s.focus?.length ? { focus: s.focus, isolate: !!s.isolate } : {}),
    ...(s.section ? { section: { normal: s.section.normal, offset: s.section.offset ?? 0 } } : {}),
    ...(s.highlight?.parts?.length
      ? { bodyColors: new Map(s.highlight.parts.map((p) => [p, HIGHLIGHT])) }
      : {}),
    ...(s.highlight?.faces?.length ? { faces: facePicks(s.highlight.faces) } : {}),
    ...(box ? { box } : {}),
    ...(s.rendered ? { rendered: true } : {}),
  };
}

/** A PNG (data URL) of the model as shown now (moving parts in their pose). */
export function renderShot(shot: Shot): string {
  return viewport().render(renderOptions(shot, shot.box));
}
