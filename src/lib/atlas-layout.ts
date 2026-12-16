import type { GraphForces, GraphPositions } from "@/lib/graph-layout";

export type AtlasVariant = "genre" | "artist";

export const GENRE_ATLAS_FORCES: GraphForces = {
  centerStrength: 0.008,
  repelStrength: 10500,
  linkStrength: 0.72,
  linkDistance: 680,
};

export const ARTIST_ATLAS_FORCES: GraphForces = {
  centerStrength: 0.008,
  repelStrength: 11000,
  linkStrength: 0.72,
  linkDistance: 780,
};

export function defaultAtlasForces(variant: AtlasVariant): GraphForces {
  return variant === "genre" ? GENRE_ATLAS_FORCES : ARTIST_ATLAS_FORCES;
}

/**
 * Perceptual score blending album count and connection degree so
 * well-connected hubs (e.g. "house") stand out sharply from leaf nodes.
 */
export function atlasNodeScore(weight: number, degree: number, variant: AtlasVariant) {
  const safeWeight = Math.max(1, weight);
  const safeDegree = Math.max(0, degree);
  return variant === "genre"
    ? safeWeight + safeDegree * 1.6
    : safeWeight + safeDegree * 0.7;
}

export function atlasNodeRadius(
  weight: number,
  maxScore: number,
  variant: AtlasVariant,
  degree = 0,
) {
  const score = atlasNodeScore(weight, degree, variant);
  const denom = Math.log1p(Math.max(1, maxScore));
  const norm = denom > 0 ? Math.min(1, Math.log1p(score) / denom) : 0;
  const curved = norm ** 1.5;
  return variant === "genre" ? 12 + curved * 48 : 9 + curved * 33;
}

/** Log-normalized catalog weight in [0, 1] where 1-album leaves map to 0 and top hub maps to 1. */
export function atlasWeightNorm(weight: number, maxWeight: number) {
  const w = Math.max(1, weight);
  const max = Math.max(1, maxWeight);
  if (max <= 1) return 1;
  return Math.min(1, Math.max(0, Math.log(w) / Math.log(max)));
}

/**
 * 1 at or zoomed out past fitted overview; smoothly decays to 0 by ~10x fitted zoom
 * so cartographic landmark promotion hands off seamlessly into normal detail view.
 */
export function atlasOverviewFactor(viewK: number, fittedK: number) {
  const safeFit = Math.max(1e-6, fittedK);
  const ratio = viewK / safeFit;
  if (ratio <= 1) return 1;
  if (ratio >= 10) return 0;
  return Math.max(0, Math.min(1, 1 - Math.log(ratio) / Math.log(10)));
}

export type AtlasLandmarkCandidate = {
  id: string;
  x: number;
  y: number;
  baseR: number;
  weight: number;
  weightNorm: number;
  degree: number;
  forced?: boolean;
  matched?: boolean;
};

export type AtlasDisc = {
  id: string;
  x: number;
  y: number;
  r: number;
};

export type AtlasBox = {
  x: number;
  y: number;
  w: number;
  h: number;
};

/**
 * Greedy screen-space landmark promotion: walks visible nodes in rank order
 * (forced hover/selection first, then matching/catalog weight desc -> degree desc -> id asc)
 * and promotes non-overlapping top hubs to readable overview portraits/covers.
 * Broad filters never bypass the collision or count cap; colliding runners-up stay dots
 * until zoom opens room.
 */
export function selectAtlasLandmarks(
  candidates: readonly AtlasLandmarkCandidate[],
  options: {
    variant: AtlasVariant;
    overviewFactor: number;
    farOutScale: number;
    width: number;
    height: number;
    filterActive?: boolean;
    preSorted?: boolean;
  },
): { radii: Map<string, number>; discs: AtlasDisc[] } {
  const radii = new Map<string, number>();
  const discs: AtlasDisc[] = [];
  const { variant, overviewFactor, farOutScale, width, height, filterActive = false, preSorted = false } = options;
  if (overviewFactor <= 0.02 || !candidates.length || width <= 0 || height <= 0) {
    return { radii, discs };
  }

  const ordered = preSorted
    ? candidates
    : [...candidates].sort((a, b) =>
        Number(Boolean(b.forced)) - Number(Boolean(a.forced))
        || Number(Boolean(b.matched)) - Number(Boolean(a.matched))
        || b.weight - a.weight
        || b.degree - a.degree
        || a.id.localeCompare(b.id),
      );

  const hasMultiAlbum = ordered.some((c) => (!filterActive || c.matched) && c.weight >= 2);
  const baseLimit = width < 640
    ? (variant === "genre" ? 9 : 8)
    : width < 960
      ? (variant === "genre" ? 15 : 14)
      : (variant === "genre" ? 24 : 26);
  // As the user zooms in (overviewFactor -> 0), allow more runners-up to promote cleanly.
  const limit = Math.round(baseLimit + (1 - overviewFactor) * 28);
  const pad = (width < 640 ? 7 : 10) * overviewFactor + 4;

  const targetRadiusOf = (c: AtlasLandmarkCandidate) => {
    const rawTarget = variant === "genre"
      ? (12 + c.weightNorm ** 1.25 * 11) * farOutScale
      : (10.5 + c.weightNorm ** 1.3 * 9.5) * farOutScale;
    return Math.max(c.baseR, c.baseR + (rawTarget - c.baseR) * overviewFactor);
  };

  // Pass 1: forced nodes (hovered / selected) always reserve their disc first.
  for (let i = 0; i < ordered.length; i++) {
    const c = ordered[i];
    if (!c.forced) continue;
    const targetR = targetRadiusOf(c);
    radii.set(c.id, targetR);
    discs.push({ id: c.id, x: c.x, y: c.y, r: targetR });
  }

  // Pass 2: bounded, collision-checked promotion in rank order.
  let nonForcedCount = 0;
  for (let i = 0; i < ordered.length && nonForcedCount < limit; i++) {
    const c = ordered[i];
    if (c.forced) continue;
    if (filterActive && !c.matched) continue;
    if (hasMultiAlbum && c.weight < 2) continue;

    const targetR = targetRadiusOf(c);
    if (c.x < targetR + 4 || c.x > width - targetR - 4 || c.y < targetR + 4 || c.y > height - targetR - 4) {
      continue;
    }
    let clashes = false;
    for (let j = 0; j < discs.length; j++) {
      const d = discs[j];
      const minDist = targetR + d.r + pad;
      const dx = c.x - d.x;
      const dy = c.y - d.y;
      if (dx * dx + dy * dy < minDist * minDist) {
        clashes = true;
        break;
      }
    }
    if (clashes) continue;
    nonForcedCount++;
    radii.set(c.id, targetR);
    discs.push({ id: c.id, x: c.x, y: c.y, r: targetR });
  }

  return { radii, discs };
}

export function circleIntersectsBox(cx: number, cy: number, r: number, box: AtlasBox, pad = 0) {
  const nearestX = Math.max(box.x, Math.min(cx, box.x + box.w));
  const nearestY = Math.max(box.y, Math.min(cy, box.y + box.h));
  const dx = cx - nearestX;
  const dy = cy - nearestY;
  const rr = r + pad;
  return dx * dx + dy * dy < rr * rr;
}

/**
 * Try 4 cardinal positions (below, above, right, left) around a node and pick the
 * first in-bounds box that clears all placed labels and all other landmark discs.
 */
export function pickAtlasLabelPlacement(
  node: { id: string; x: number; y: number; r: number },
  size: { w: number; h: number },
  bounds: { width: number; height: number },
  placedBoxes: readonly AtlasBox[],
  landmarkDiscs: readonly AtlasDisc[],
  strong: boolean,
): AtlasBox | null {
  const gap = 5;
  const { w, h } = size;
  const clampX = (x: number) => Math.max(4, Math.min(bounds.width - w - 4, x));
  const candidates: AtlasBox[] = [
    { x: clampX(node.x - w / 2), y: node.y + node.r + gap, w, h },
    { x: clampX(node.x - w / 2), y: node.y - node.r - gap - h, w, h },
    { x: clampX(node.x + node.r + gap + 1), y: node.y - h / 2, w, h },
    { x: clampX(node.x - node.r - gap - 1 - w), y: node.y - h / 2, w, h },
  ];

  const boxClashes = (box: AtlasBox) =>
    placedBoxes.some(
      (other) => box.x < other.x + other.w + 4 && box.x + box.w + 4 > other.x
        && box.y < other.y + other.h + 3 && box.y + box.h + 3 > other.y,
    );
  const discHits = (box: AtlasBox) => {
    let hits = 0;
    for (let i = 0; i < landmarkDiscs.length; i++) {
      const d = landmarkDiscs[i];
      if (d.id === node.id) continue;
      if (circleIntersectsBox(d.x, d.y, d.r, box, 3)) hits++;
    }
    return hits;
  };

  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    if (c.y < 4 || c.y + h > bounds.height - 4) continue;
    if (boxClashes(c)) continue;
    if (discHits(c) > 0) continue;
    return c;
  }

  if (!strong) return null;

  let best: AtlasBox | null = null;
  let bestScore = Infinity;
  for (let i = 0; i < candidates.length; i++) {
    const c = {
      ...candidates[i],
      y: Math.max(4, Math.min(bounds.height - h - 4, candidates[i].y)),
    };
    const score = discHits(c) * 10 + (boxClashes(c) ? 1 : 0);
    if (score < bestScore) {
      bestScore = score;
      best = c;
    }
  }
  return best;
}

/**
 * Push overlapping circles apart in world space using each node's actual visual
 * radius + padding so settled server layouts have clean separation and zero pileups.
 */
export function relaxAtlasOverlaps(
  nodeIds: readonly string[],
  positions: GraphPositions,
  radii: ReadonlyMap<string, number>,
  padding = 18,
  iterations = 28,
): GraphPositions {
  const n = nodeIds.length;
  if (n <= 1) return positions;

  const xs = new Float64Array(n);
  const ys = new Float64Array(n);
  const rs = new Float64Array(n);
  let maxR = 12;
  for (let i = 0; i < n; i++) {
    const pt = positions[nodeIds[i]] ?? [0, 0];
    xs[i] = pt[0];
    ys[i] = pt[1];
    const r = radii.get(nodeIds[i]) ?? 12;
    rs[i] = r;
    if (r > maxR) maxR = r;
  }

  const cellSize = Math.max(32, maxR * 2 + padding);
  const invCell = 1 / cellSize;

  for (let iter = 0; iter < iterations; iter++) {
    const grid = new Map<string, number[]>();
    for (let i = 0; i < n; i++) {
      const cx = Math.floor(xs[i] * invCell);
      const cy = Math.floor(ys[i] * invCell);
      const key = `${cx},${cy}`;
      const bucket = grid.get(key);
      if (bucket) bucket.push(i);
      else grid.set(key, [i]);
    }

    let maxOverlap = 0;
    for (let i = 0; i < n; i++) {
      const cx = Math.floor(xs[i] * invCell);
      const cy = Math.floor(ys[i] * invCell);
      for (let gx = cx - 1; gx <= cx + 1; gx++) {
        for (let gy = cy - 1; gy <= cy + 1; gy++) {
          const bucket = grid.get(`${gx},${gy}`);
          if (!bucket) continue;
          for (let b = 0; b < bucket.length; b++) {
            const j = bucket[b];
            if (j <= i) continue;
            let dx = xs[j] - xs[i];
            let dy = ys[j] - ys[i];
            const minDist = rs[i] + rs[j] + padding;
            const d2 = dx * dx + dy * dy;
            if (d2 >= minDist * minDist) continue;
            let dist = Math.sqrt(d2);
            if (dist < 0.01) {
              const angle = ((i * 31 + j * 17) % 360) * (Math.PI / 180);
              dx = Math.cos(angle);
              dy = Math.sin(angle);
              dist = 1;
            }
            const overlap = minDist - dist;
            if (overlap > maxOverlap) maxOverlap = overlap;
            const nx = dx / dist;
            const ny = dy / dist;
            // Heavier (larger) hubs yield less than small leaf nodes.
            const wi = rs[i] * rs[i];
            const wj = rs[j] * rs[j];
            const shareI = (wj / (wi + wj)) * 0.65;
            const shareJ = (wi / (wi + wj)) * 0.65;
            xs[i] -= nx * overlap * shareI;
            ys[i] -= ny * overlap * shareI;
            xs[j] += nx * overlap * shareJ;
            ys[j] += ny * overlap * shareJ;
          }
        }
      }
    }
    if (maxOverlap < 0.5) break;
  }

  const out = Object.create(null) as GraphPositions;
  for (let i = 0; i < n; i++) {
    out[nodeIds[i]] = [xs[i], ys[i]];
  }
  return out;
}

export type GenreCoverCandidate = {
  slug: string;
  title: string;
  coverPath: string | null;
  coverUrl: string | null;
  rating: number | null;
};

/**
 * Assign each genre a primary cover from its popularity-ranked candidates while
 * deduplicating primary covers across genres so no two genre dots display the
 * same album unless a genre has no unused cover candidates left.
 */
export function assignDeduplicatedGenreCovers<
  G extends { id: string; albumCount: number; name: string },
  C extends GenreCoverCandidate,
>(
  genreList: readonly G[],
  candidatesByGenre: ReadonlyMap<string, readonly C[]>,
): Map<string, C[]> {
  const ordered = [...genreList].sort(
    (a, b) => a.albumCount - b.albumCount || a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
  );
  const usedPrimary = new Set<string>();
  const result = new Map<string, C[]>();

  for (const genre of ordered) {
    const candidates = candidatesByGenre.get(genre.id) ?? [];
    if (!candidates.length) {
      result.set(genre.id, []);
      continue;
    }
    const withArt = candidates.filter((c) => Boolean(c.coverPath || c.coverUrl));
    const pool = withArt.length ? withArt : candidates;

    let primary = pool.find((c) => !usedPrimary.has(c.slug));
    if (!primary) primary = pool[0];
    usedPrimary.add(primary.slug);

    const extras = pool.filter((c) => c.slug !== primary.slug).slice(0, 2);
    result.set(genre.id, [primary, ...extras]);
  }
  return result;
}
