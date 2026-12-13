export type BuildNodeLike = {
  id: string;
  x: number;
  y: number;
  degree: number;
};

export type BuildEdgeLike = {
  sourceId: string;
  targetId: string;
  similarity: number;
};

export type BuildCameraTarget = { x: number; y: number; k: number };

export const MANUAL_CAMERA_HOLD_MS = 6_000;
export const MIN_BUILD_RATE = 1;
export const MAX_BUILD_RATE = 200;
export const DEFAULT_BUILD_RATE = 12;

/**
 * Logarithmic slider mapping (0..100 -> 1..200 dots/sec) so low speeds (1-20/s)
 * have fine control while high speeds can sweep 2,700+ albums in ~15 seconds.
 */
export function sliderToBuildRate(slider: number): number {
  const t = Math.max(0, Math.min(1, slider / 100));
  const raw = MIN_BUILD_RATE * (MAX_BUILD_RATE / MIN_BUILD_RATE) ** t;
  return Math.max(MIN_BUILD_RATE, Math.min(MAX_BUILD_RATE, Math.round(raw)));
}

export function buildRateToSlider(rate: number): number {
  const clamped = Math.max(MIN_BUILD_RATE, Math.min(MAX_BUILD_RATE, rate));
  return Math.round((Math.log(clamped / MIN_BUILD_RATE) / Math.log(MAX_BUILD_RATE / MIN_BUILD_RATE)) * 100);
}

/**
 * Build an Obsidian-style random organic spawn order:
 * starts from a random node (or selected seed), then mixes random neighbor-frontier
 * picks (~65%) with random catalog jumps (~35%) so clusters bud organically while
 * new islands pop up and get pulled together by live physics.
 */
export function computeBuildOrder<T extends BuildNodeLike>(
  nodes: readonly T[],
  edges: readonly BuildEdgeLike[],
  seedId?: string | null,
  random: () => number = Math.random,
): T[] {
  if (nodes.length <= 1) return [...nodes];

  const byId = new Map(nodes.map((node) => [node.id, node]));
  const neighbors = new Map<string, string[]>();
  for (const node of nodes) neighbors.set(node.id, []);
  for (const edge of edges) {
    if (!byId.has(edge.sourceId) || !byId.has(edge.targetId) || edge.sourceId === edge.targetId) continue;
    neighbors.get(edge.sourceId)!.push(edge.targetId);
    neighbors.get(edge.targetId)!.push(edge.sourceId);
  }

  // O(1) swap-remove pool of unvisited nodes + O(1) swap-remove frontier of unvisited neighbors.
  const remaining = [...nodes];
  const remainingIndex = new Map<string, number>();
  remaining.forEach((node, idx) => remainingIndex.set(node.id, idx));

  const frontier: string[] = [];
  const frontierIndex = new Map<string, number>();

  const removeRemaining = (id: string) => {
    const idx = remainingIndex.get(id);
    if (idx === undefined) return;
    const last = remaining.pop()!;
    remainingIndex.delete(id);
    if (idx < remaining.length) {
      remaining[idx] = last;
      remainingIndex.set(last.id, idx);
    }
  };

  const removeFrontier = (id: string) => {
    const idx = frontierIndex.get(id);
    if (idx === undefined) return;
    const last = frontier.pop()!;
    frontierIndex.delete(id);
    if (idx < frontier.length) {
      frontier[idx] = last;
      frontierIndex.set(last, idx);
    }
  };

  const visited = new Set<string>();
  const ordered: T[] = [];

  const visit = (node: T) => {
    visited.add(node.id);
    removeRemaining(node.id);
    removeFrontier(node.id);
    ordered.push(node);
    for (const neighborId of neighbors.get(node.id) ?? []) {
      if (!visited.has(neighborId) && !frontierIndex.has(neighborId)) {
        frontierIndex.set(neighborId, frontier.length);
        frontier.push(neighborId);
      }
    }
  };

  const first = seedId && byId.has(seedId)
    ? byId.get(seedId)!
    : remaining[Math.floor(random() * remaining.length)];
  visit(first);

  while (remaining.length > 0) {
    let next: T;
    if (frontier.length > 0 && random() < 0.65) {
      const pickId = frontier[Math.floor(random() * frontier.length)];
      next = byId.get(pickId)!;
    } else {
      next = remaining[Math.floor(random() * remaining.length)];
    }
    visit(next);
  }
  return ordered;
}

/**
 * Pick a non-predetermined spawn position for a newly appearing node:
 * - If it has already-spawned neighbors, spawn at a random angle & nearby offset from them.
 * - Otherwise, spawn at a random angle around the current cluster's edge so physics pulls it in.
 */
export function computeSpawnPosition(
  spawnedNeighbors: readonly { x: number; y: number }[],
  revealed: readonly { x: number; y: number }[],
  random: () => number = Math.random,
): { x: number; y: number } {
  const angle = random() * Math.PI * 2;
  if (spawnedNeighbors.length > 0) {
    const anchor = spawnedNeighbors[Math.floor(random() * spawnedNeighbors.length)];
    const dist = 36 + random() * 64;
    return { x: anchor.x + Math.cos(angle) * dist, y: anchor.y + Math.sin(angle) * dist };
  }
  if (!revealed.length) return { x: 0, y: 0 };

  let sumX = 0;
  let sumY = 0;
  for (const node of revealed) {
    sumX += node.x;
    sumY += node.y;
  }
  const cx = sumX / revealed.length;
  const cy = sumY / revealed.length;
  let maxDist = 0;
  for (const node of revealed) {
    const d = Math.hypot(node.x - cx, node.y - cy);
    if (d > maxDist) maxDist = d;
  }
  const dist = Math.max(75, maxDist * (0.45 + random() * 0.55) + 30);
  return { x: cx + Math.cos(angle) * dist, y: cy + Math.sin(angle) * dist };
}

/**
 * Compute a smooth auto-framing camera target for the currently revealed nodes.
 * Starts tightly zoomed in on a single dot (k = 2.6) and gradually zooms out as
 * the bounding box of revealed nodes expands.
 */
export function computeBuildCameraTarget(
  revealed: readonly { x: number; y: number }[],
  width: number,
  height: number,
): BuildCameraTarget | null {
  if (!revealed.length || width <= 0 || height <= 0) return null;

  const marginX = 64;
  const marginTop = 64;
  const marginBottom = width < 640 ? 156 : 132;
  const availW = Math.max(80, width - marginX * 2);
  const availH = Math.max(80, height - marginTop - marginBottom);
  const centerX = marginX + availW / 2;
  const centerY = marginTop + availH / 2;

  if (revealed.length === 1) {
    const k = 2.6;
    return { k, x: centerX - revealed[0].x * k, y: centerY - revealed[0].y * k };
  }

  let framed = revealed;
  if (revealed.length > 60) {
    const xs = revealed.map((n) => n.x).sort((a, b) => a - b);
    const ys = revealed.map((n) => n.y).sort((a, b) => a - b);
    const lo = Math.floor(revealed.length * 0.01);
    const hi = Math.min(revealed.length - 1, Math.ceil(revealed.length * 0.99));
    const core = revealed.filter((n) => n.x >= xs[lo] && n.x <= xs[hi] && n.y >= ys[lo] && n.y <= ys[hi]);
    if (core.length > 20) framed = core;
  }

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const node of framed) {
    if (node.x < minX) minX = node.x;
    if (node.x > maxX) maxX = node.x;
    if (node.y < minY) minY = node.y;
    if (node.y > maxY) maxY = node.y;
  }

  // Pad the world bounds so the first few closely-spaced dots stay gracefully zoomed in.
  const worldPad = 48;
  const spanX = Math.max(1, maxX - minX + worldPad * 2);
  const spanY = Math.max(1, maxY - minY + worldPad * 2);
  const k = Math.max(0.02, Math.min(2.4, Math.min(availW / spanX, availH / spanY)));
  const midX = (minX + maxX) / 2;
  const midY = (minY + maxY) / 2;
  return { k, x: centerX - midX * k, y: centerY - midY * k };
}
