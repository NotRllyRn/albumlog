import { describe, expect, it } from "vitest";

import { computeGraphLayout, createLayoutData, DEFAULT_GRAPH_FORCES, GraphLayout, SETTLED_SPEED, WARM_TICK_LIMIT } from "./graph-layout";

const nodes = [{ id: "a" }, { id: "b" }, { id: "c" }];
const edges = [
  { source: "c", target: "a", similarity: 0.85 },
  { source: "c", target: "b", similarity: 0.75 },
];

describe("graph layout", () => {
  it("keeps prior coordinates and seeds a new node beside a deterministic random neighbor", () => {
    const previous = { a: [-500, 100] as [number, number], b: [500, 100] as [number, number] };
    const { positions } = createLayoutData(nodes, edges, previous);
    expect(Array.from(positions.subarray(0, 4))).toEqual([-500, 100, 500, 100]);
    expect(createLayoutData(nodes, [...edges].reverse(), previous).positions).toEqual(positions);
    const offset = Math.min(
      Math.hypot(positions[4] - previous.a[0], positions[5] - previous.a[1]),
      Math.hypot(positions[4] - previous.b[0], positions[5] - previous.b[1]),
    );
    expect(offset).toBeGreaterThanOrEqual(32);
    expect(offset).toBeLessThanOrEqual(76);
  });

  it("moves an added node from its warm seed and converges below the velocity threshold", async () => {
    const initial = await computeGraphLayout(nodes.slice(0, 2), [{ source: "a", target: "b", similarity: 0.9 }]);
    const seeded = createLayoutData(nodes, edges, initial.positions).positions;
    const warm = await computeGraphLayout(nodes, edges, { previousPositions: initial.positions });
    expect(initial.maxSpeed).toBeLessThan(SETTLED_SPEED);
    expect(warm.maxSpeed).toBeLessThan(SETTLED_SPEED);
    expect(warm.ticks).toBeLessThan(WARM_TICK_LIMIT);
    expect(Math.hypot(warm.positions.c[0] - seeded[4], warm.positions.c[1] - seeded[5])).toBeGreaterThan(1);
    expect(await computeGraphLayout(nodes, edges, { previousPositions: initial.positions })).toEqual(warm);
  });

  it("keeps a dragged node pinned and can resume when released", () => {
    const layout = new GraphLayout(createLayoutData(nodes, edges));
    layout.configure(DEFAULT_GRAPH_FORCES, 0.8);
    layout.move(2, 300, 250, true);
    for (let i = 0; i < 25; i++) layout.tick();
    expect(Array.from(layout.positions.subarray(4))).toEqual([300, 250]);
    layout.move(2, 300, 250, false);
    while (layout.active) layout.tick();
    expect(Array.from(layout.positions.subarray(4))).not.toEqual([300, 250]);
    expect(layout.maxSpeed).toBeLessThan(SETTLED_SPEED);
  });

  it("separates coincident positions and honors the tick cap", () => {
    const layout = new GraphLayout(createLayoutData(nodes, edges, { a: [0, 0], b: [0, 0], c: [0, 0] }));
    layout.configure(DEFAULT_GRAPH_FORCES, 0);
    layout.reheat(1, 1);
    layout.tick();
    expect(layout.active).toBe(false);
    expect(layout.ticks).toBe(1);
    expect(layout.positions.every(Number.isFinite)).toBe(true);
    expect(Array.from(layout.positions.subarray(0, 2))).not.toEqual(Array.from(layout.positions.subarray(2, 4)));
  });

  it("settles 3,000 nodes and 15,000 links with finite positions", async () => {
    const nodes = Array.from({ length: 3000 }, (_, i) => ({ id: `album-${i}` }));
    const links = nodes.flatMap(({ id }, i) => [1, 4, 11, 19, 104].map((offset, rank) => ({
      source: id, target: nodes[(i + offset) % nodes.length].id, similarity: 0.9 - rank * 0.07,
    })));
    const settled = await computeGraphLayout(nodes, links);
    expect(settled.maxSpeed).toBeLessThan(SETTLED_SPEED);
    expect(Object.values(settled.positions).flat().every(Number.isFinite)).toBe(true);
    const added = { id: "new-album" };
    const warm = await computeGraphLayout([...nodes, added], [...links, { source: added.id, target: nodes[0].id, similarity: 0.8 }],
      { previousPositions: settled.positions });
    expect(warm.maxSpeed).toBeLessThan(SETTLED_SPEED);
    expect(Object.values(warm.positions).flat().every(Number.isFinite)).toBe(true);
  }, 120_000);
});
