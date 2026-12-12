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
 * Order nodes organically via strongest-edge-first BFS starting from either a
 * user-selected seed node or the highest-degree central hub.
 */
export function computeBuildOrder<T extends BuildNodeLike>(
  nodes: readonly T[],
  edges: readonly BuildEdgeLike[],
  seedId?: string | null,
): T[] {
  if (nodes.length <= 1) return [...nodes];

  const byId = new Map(nodes.map((node) => [node.id, node]));
  const neighbors = new Map<string, Array<{ id: string; similarity: number }>>();
  for (const node of nodes) neighbors.set(node.id, []);
  for (const edge of edges) {
    if (!byId.has(edge.sourceId) || !byId.has(edge.targetId) || edge.sourceId === edge.targetId) continue;
    neighbors.get(edge.sourceId)!.push({ id: edge.targetId, similarity: edge.similarity });
    neighbors.get(edge.targetId)!.push({ id: edge.sourceId, similarity: edge.similarity });
  }
  for (const list of neighbors.values()) {
    list.sort((a, b) => b.similarity - a.similarity || a.id.localeCompare(b.id));
  }

  let meanX = 0;
  let meanY = 0;
  for (const node of nodes) {
    meanX += node.x;
    meanY += node.y;
  }
  meanX /= nodes.length;
  meanY /= nodes.length;

  const ranked = [...nodes].sort((a, b) => {
    if (b.degree !== a.degree) return b.degree - a.degree;
    const da = (a.x - meanX) ** 2 + (a.y - meanY) ** 2;
    const db = (b.x - meanX) ** 2 + (b.y - meanY) ** 2;
    return da - db || a.id.localeCompare(b.id);
  });

  const visited = new Set<string>();
  const ordered: T[] = [];

  const bfsFrom = (start: T) => {
    visited.add(start.id);
    const queue: T[] = [start];
    let head = 0;
    while (head < queue.length) {
      const current = queue[head++];
      ordered.push(current);
      for (const next of neighbors.get(current.id) ?? []) {
        if (visited.has(next.id)) continue;
        visited.add(next.id);
        const target = byId.get(next.id);
        if (target) queue.push(target);
      }
    }
  };

  if (seedId && byId.has(seedId)) {
    bfsFrom(byId.get(seedId)!);
  }
  for (const candidate of ranked) {
    if (!visited.has(candidate.id)) bfsFrom(candidate);
  }
  return ordered;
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
