import type { GraphForces } from "@/lib/graph-layout";

export type AtlasVariant = "genre" | "artist";

export const GENRE_ATLAS_FORCES: GraphForces = {
  centerStrength: 0.015,
  repelStrength: 5200,
  linkStrength: 0.85,
  linkDistance: 460,
};

export const ARTIST_ATLAS_FORCES: GraphForces = {
  centerStrength: 0.014,
  repelStrength: 4600,
  linkStrength: 0.82,
  linkDistance: 540,
};

export function defaultAtlasForces(variant: AtlasVariant): GraphForces {
  return variant === "genre" ? GENRE_ATLAS_FORCES : ARTIST_ATLAS_FORCES;
}

/**
 * Perceptual radius scale blending album count and connection degree so
 * well-connected hubs (e.g. "house") stand out sharply from small leaf nodes.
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
  const curved = norm ** 1.45;
  return variant === "genre" ? 16 + curved * 88 : 14 + curved * 68;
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
 *
 * Processes smaller/more constrained genres first (ascending albumCount) so
 * niche genres keep their signature record while huge umbrella genres easily
 * take their next most popular unused album.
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
