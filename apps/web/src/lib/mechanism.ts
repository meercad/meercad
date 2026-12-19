/**
 * Joints kept in older designs. Making and moving joints left the app for the App Store start; a
 * design that holds joints still opens, keeps them unchanged and shows every part at rest. Parts
 * joined to each other still move together, so editing such a design does not pull it apart.
 */
import type { Joint } from "@meercad/schema";
import { currentDoc } from "../store";

/**
 * The part and every part joined to it, directly or through others (not through the ground). Moving
 * one of them alone would pull its joints apart, so they move together.
 */
export function joinedParts(
  part: string,
  joints: readonly Joint[] = currentDoc().mechanism?.joints ?? [],
): string[] {
  const group = new Set([part]);

  for (let grew = true; grew;) {
    grew = false;

    for (const j of joints) {
      if (j.suppressed || j.b === "ground") continue;

      for (const [x, y] of [
        [j.a, j.b],
        [j.b, j.a],
      ] as const) {
        if (group.has(x) && !group.has(y)) {
          group.add(y);
          grew = true;
        }
      }
    }
  }

  return [...group];
}
