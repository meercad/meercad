/**
 * Joints kept in older designs (mechanism.ts): parts joined to each other still move together.
 */
import { describe, expect, it } from "vitest";
import type { Joint } from "@meercad/schema";
import { joinedParts } from "./mechanism";

const joint = (id: string, a: string, b: string, extra: Partial<Joint> = {}): Joint => ({
  id,
  type: "revolute",
  a,
  b,
  anchor: { axis: { ref: "origin.Z" } },
  ...extra,
});

describe("joined parts", () => {
  it("follow joints both ways and through other parts, not through the ground or a suppressed joint", () => {
    const joints = [
      joint("j1", "arm", "base"),
      joint("j2", "hand", "arm"),
      joint("j3", "base", "ground"),
      joint("j4", "lid", "hand", { suppressed: true }),
    ];

    expect(joinedParts("hand", joints).sort()).toEqual(["arm", "base", "hand"]);
    expect(joinedParts("lid", joints)).toEqual(["lid"]);
  });

  it("is the part alone in a design without joints", () => {
    expect(joinedParts("ex1", [])).toEqual(["ex1"]);
  });
});
