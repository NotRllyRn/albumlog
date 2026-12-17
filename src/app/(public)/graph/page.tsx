import type { Metadata } from "next";
import { connection } from "next/server";

import { SimilarityGraph } from "@/components/public/graph/similarity-graph";
import { getDatabase } from "@/db";
import { DEFAULT_HYBRID_MIN_SIMILARITY } from "@/lib/graph-layout";
import { getCompactAlbumGraphJson, type CompactAlbumGraph } from "@/lib/similarity";

export const metadata: Metadata = { title: "Graph" };

export default async function GraphPage({
  searchParams,
}: {
  searchParams: Promise<{ album?: string }>;
}) {
  await connection();
  const [raw, params] = await Promise.all([
    getCompactAlbumGraphJson(getDatabase().db, { mode: "hybrid", minSimilarity: DEFAULT_HYBRID_MIN_SIMILARITY }),
    searchParams,
  ]);
  const initial = JSON.parse(raw) as CompactAlbumGraph;
  return <SimilarityGraph initial={initial} initialAlbumSlug={params.album ?? null} />;
}
