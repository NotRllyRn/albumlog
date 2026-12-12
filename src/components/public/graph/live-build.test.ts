import { describe, expect, it } from "vitest";

import {
  buildRateToSlider,
  computeBuildCameraTarget,
  computeBuildOrder,
  MAX_BUILD_RATE,
  MIN_BUILD_RATE,
  sliderToBuildRate,
} from "./live-build";

describe("live-build helpers", () => {
  it("maps slider positions logarithmically between min and max build rates", () => {
    expect(sliderToBuildRate(0)).toBe(MIN_BUILD_RATE);
    expect(sliderToBuildRate(100)).toBe(MAX_BUILD_RATE);
    const mid = sliderToBuildRate(50);
    expect(mid).toBeGreaterThan(10);
    expect(mid).toBeLessThan(20);
    expect(sliderToBuildRate(buildRateToSlider(12))).toBe(12);
  });

  it("grows organically via strongest-edge-first BFS from the hub or selected seed", () => {
    const nodes = [
      { id: "a", x: 0, y: 0, degree: 2 },
      { id: "b", x: 10, y: 0, degree: 1 },
      { id: "c", x: -10, y: 0, degree: 1 },
      { id: "isolated", x: 500, y: 500, degree: 0 },
    ];
    const edges = [
      { sourceId: "a", targetId: "b", similarity: 0.4 },
      { sourceId: "a", targetId: "c", similarity: 0.9 },
    ];

    expect(computeBuildOrder(nodes, edges).map((n) => n.id)).toEqual(["a", "c", "b", "isolated"]);
    expect(computeBuildOrder(nodes, edges, "b").map((n) => n.id)).toEqual(["b", "a", "c", "isolated"]);
  });

  it("starts tightly zoomed in on a single dot and zooms out as the graph expands", () => {
    const one = computeBuildCameraTarget([{ x: 100, y: -50 }], 1200, 800)!;
    const small = computeBuildCameraTarget([
      { x: 100, y: -50 },
      { x: 250, y: 100 },
    ], 1200, 800)!;
    const wide = computeBuildCameraTarget([
      { x: -1200, y: -900 },
      { x: 1200, y: 900 },
    ], 1200, 800)!;

    expect(one.k).toBeCloseTo(2.6, 5);
    expect(small.k).toBeLessThan(one.k);
    expect(wide.k).toBeLessThan(small.k);
    expect(wide.k).toBeGreaterThanOrEqual(0.02);
  });
});
