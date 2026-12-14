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
  computeSpawnClusterSummary,
  computeSpawnPosition,
  computeSpawnPositionFromSummary,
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

  it("produces identical physics via incremental spawnNodes vs full active-mask rebuild (including >250 large threshold)", () => {
    const count = 270;
    const nodes = Array.from({ length: count }, (_, i) => ({ id: `n${i}` }));
    const edges = [];
    for (let i = 0; i < count - 1; i++) {
      edges.push({ source: `n${i}`, target: `n${i + 1}`, similarity: 0.75 });
      if (i + 5 < count) edges.push({ source: `n${i}`, target: `n${i + 5}`, similarity: 0.55 });
      if (i + 17 < count) edges.push({ source: `n${i}`, target: `n${i + 17}`, similarity: 0.85 });
    }
    const baseData = createLayoutData(nodes, edges);
    const cloneData = () => ({
      positions: new Float32Array(baseData.positions),
      externalNodes: new Uint8Array(baseData.externalNodes),
      endpoints: new Int32Array(baseData.endpoints),
      similarities: new Float32Array(baseData.similarities),
      externalEdges: new Uint8Array(baseData.externalEdges),
    });

    const incremental = new GraphLayout(cloneData());
    const maskInc = new Uint8Array(count);
    incremental.setActiveMask(maskInc);
    incremental.configure(DEFAULT_GRAPH_FORCES, 0.6);

    const spawns = Array.from({ length: count }, (_, index) => ({
      index,
      x: (index % 19) * 24 - 200,
      y: Math.floor(index / 19) * 24 - 160,
    }));
    // Spawn in multiple batches crossing the 250-node large-graph boundary.
    for (let start = 0; start < count; start += 45) {
      incremental.spawnNodes(spawns.slice(start, start + 45), 0.6);
    }

    const fresh = new GraphLayout(cloneData());
    const maskFresh = new Uint8Array(count).fill(1);
    for (const s of spawns) {
      fresh.positions[s.index * 2] = s.x;
      fresh.positions[s.index * 2 + 1] = s.y;
    }
    fresh.setActiveMask(maskFresh);
    fresh.configure(DEFAULT_GRAPH_FORCES, 0.6);
    fresh.reheat(0.6, 4000);

    for (let step = 0; step < 5; step++) {
      incremental.tick();
      fresh.tick();
    }
    for (let i = 0; i < incremental.positions.length; i++) {
      expect(incremental.positions[i]).toBeCloseTo(fresh.positions[i], 3);
    }
  });

  it("summarizes cluster bounds and frames prefixes without slicing", () => {
    const pts = Array.from({ length: 120 }, (_, i) => ({
      x: i === 119 ? 50_000 : (i - 60) * 10,
      y: i === 119 ? -50_000 : ((i * 7) % 80) * 10 - 400,
    }));
    const summary = computeSpawnClusterSummary(pts, 60);
    expect(summary.count).toBe(60);
    expect(summary.maxRadius).toBeGreaterThan(0);
    const pos = computeSpawnPositionFromSummary([], summary, () => 0.5);
    expect(Number.isFinite(pos.x) && Number.isFinite(pos.y)).toBe(true);

    const full = computeBuildCameraTarget(pts, 1200, 800, 120)!;
    const sliced = computeBuildCameraTarget(pts.slice(0, 80), 1200, 800)!;
    const prefix = computeBuildCameraTarget(pts, 1200, 800, 80)!;
    expect(prefix).toEqual(sliced);
    // 1% outlier trim should ignore the single 50,000 outlier at index 119.
    expect(full.k).toBeGreaterThan(0.5);

    // At 61 nodes (lo = 0, hi = 60), Float64 sorting must not exclude a boundary point like -1000.1.
    const exact61 = Array.from({ length: 61 }, (_, i) => ({
      x: i === 0 ? -1000.1 : i * 2,
      y: i * 2,
    }));
    const cam61 = computeBuildCameraTarget(exact61, 1200, 800, 61)!;
    expect(cam61.k).toBeLessThan(1.1);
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
