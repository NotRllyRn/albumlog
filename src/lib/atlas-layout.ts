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
