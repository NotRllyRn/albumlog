import type { Metadata } from "next";
import { connection } from "next/server";

import { GenresIndex } from "@/components/public/genres-index";
import type { CompactGenresAtlas } from "@/components/public/types";
import { getPublicGenresAtlas } from "@/lib/public-discovery";

export const metadata: Metadata = { title: "Genres" };

export default async function GenresPage({
  searchParams,
}: {
  searchParams: Promise<{ genre?: string; view?: string }>;
}) {
  await connection();
  const [atlas, params] = await Promise.all([getPublicGenresAtlas(), searchParams]);
  const idToIndex = new Map(atlas.genres.map((g, idx) => [g.id, idx]));
  const compactEdges: [number, number, number, number][] = [];
  for (const e of atlas.edges) {
    const s = idToIndex.get(e.source);
    const t = idToIndex.get(e.target);
    if (s === undefined || t === undefined) continue;
    compactEdges.push([s, t, Math.round(e.similarity * 1000) / 1000, e.shared]);
  }
  const initialView = params.view === "list" ? "list" : "atlas";
  const compact: CompactGenresAtlas = {
    genres: atlas.genres.map((g) => ({
      ...g,
      avgRating: g.avgRating === null ? null : Math.round(g.avgRating * 10) / 10,
      x: Math.round(g.x * 10) / 10,
      y: Math.round(g.y * 10) / 10,
      covers: g.covers.slice(0, 2).map(({ slug, title, coverPath, coverUrl }) => ({
        slug,
        title,
        coverPath,
        coverUrl,
      })),
    })),
    edges: compactEdges,
    sprite: initialView === "list" ? null : atlas.sprite,
  };
  return (
    <GenresIndex
      atlas={compact}
      initialSlug={params.genre ?? null}
      initialView={initialView}
    />
  );
}
