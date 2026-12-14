import { describe, expect, it } from "vitest";

import { createLayoutData, DEFAULT_GRAPH_FORCES, GraphLayout } from "@/lib/graph-layout";

import {
  clampGraphZoom,
  isNodeInViewport,
  MAX_GRAPH_ZOOM,
  MIN_GRAPH_ZOOM,
} from "./graph-engine";
import {
  buildRateToSlider,
  computeBuildCameraTarget,
  computeBuildOrder,
  computeSpawnPosition,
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

  it("produces a complete random-organic build order covering every node once", () => {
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

    let seed = 1;
    const rng = () => {
      seed = (seed * 16807) % 2147483647;
      return (seed - 1) / 2147483646;
    };
    const order = computeBuildOrder(nodes, edges, null, rng);
    expect(order).toHaveLength(nodes.length);
    expect(new Set(order.map((n) => n.id))).toEqual(new Set(nodes.map((n) => n.id)));

    const seeded = computeBuildOrder(nodes, edges, "b", rng);
    expect(seeded[0].id).toBe("b");
    expect(seeded).toHaveLength(nodes.length);
  });

  it("spawns connected nodes near an already-spawned neighbor and disconnected nodes around the cluster", () => {
    const near = computeSpawnPosition([{ x: 100, y: -50 }], [{ x: 100, y: -50 }], () => 0.5);
    const distNear = Math.hypot(near.x - 100, near.y - -50);
    expect(distNear).toBeGreaterThanOrEqual(36);
    expect(distNear).toBeLessThanOrEqual(100);

    const island = computeSpawnPosition([], [{ x: 0, y: 0 }, { x: 200, y: 0 }], () => 0.25);
    expect(Number.isFinite(island.x) && Number.isFinite(island.y)).toBe(true);
    expect(Math.hypot(island.x - 100, island.y)).toBeGreaterThanOrEqual(75);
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

  it("simulates live physics only on spawned nodes while leaving unspawned nodes untouched", () => {
    const nodes = [{ id: "a" }, { id: "b" }, { id: "c" }];
    const edges = [{ source: "a", target: "b", similarity: 0.9 }];
    const data = createLayoutData(nodes, edges);
    const layout = new GraphLayout(data);
    const mask = new Uint8Array(3);
    layout.setActiveMask(mask);
    layout.configure(DEFAULT_GRAPH_FORCES, 0);
    const unspawnedX = layout.positions[4];
    const unspawnedY = layout.positions[5];

    layout.spawnNodes([
      { index: 0, x: 0, y: 0 },
      { index: 1, x: 20, y: 0 },
    ], 0.8);
    for (let i = 0; i < 10; i++) layout.tick();

    // Active nodes moved under live repulsion/spring forces; unspawned node #2 stayed untouched.
    expect(layout.positions[0]).not.toBe(0);
    expect(layout.positions[2]).not.toBe(20);
    expect(layout.positions[4]).toBe(unspawnedX);
    expect(layout.positions[5]).toBe(unspawnedY);
  });
});

describe("graph viewport zoom and lost-camera helpers", () => {
  it("allows unbounded zoom-out down to float-safety floor while capping zoom-in", () => {
    expect(clampGraphZoom(0.02)).toBe(0.02);
    expect(clampGraphZoom(1e-5)).toBe(1e-5);
    expect(clampGraphZoom(1e-8)).toBe(1e-8);
    expect(clampGraphZoom(0)).toBe(MIN_GRAPH_ZOOM);
    expect(clampGraphZoom(-1)).toBe(MIN_GRAPH_ZOOM);
    expect(clampGraphZoom(MAX_GRAPH_ZOOM + 10)).toBe(MAX_GRAPH_ZOOM);
  });

  it("detects whether a node circle intersects the viewport", () => {
    expect(isNodeInViewport(100, 100, 8, 800, 600)).toBe(true);
    // Just touching each edge still counts as visible.
    expect(isNodeInViewport(-8, 100, 8, 800, 600)).toBe(true);
    expect(isNodeInViewport(808, 100, 8, 800, 600)).toBe(true);
    expect(isNodeInViewport(100, -8, 8, 800, 600)).toBe(true);
    expect(isNodeInViewport(100, 608, 8, 800, 600)).toBe(true);
    // Completely outside each edge counts as off-screen.
    expect(isNodeInViewport(-8.1, 100, 8, 800, 600)).toBe(false);
    expect(isNodeInViewport(808.1, 100, 8, 800, 600)).toBe(false);
    expect(isNodeInViewport(100, -8.1, 8, 800, 600)).toBe(false);
    expect(isNodeInViewport(100, 608.1, 8, 800, 600)).toBe(false);
  });
});
