import type { Metadata } from "next";
import { connection } from "next/server";

import { SimilarityGraph } from "@/components/public/graph/similarity-graph";
import type { GraphData } from "@/components/public/graph/types";
import { getDatabase } from "@/db";
import { getAlbumGraphJson } from "@/lib/similarity";

export const metadata: Metadata = { title: "Graph" };

export default async function GraphPage() {
  await connection();
  // Reuses the API's revision-checked JSON cache, so the first paint matches GET /api/similarity/graph.
  const initial = JSON.parse(await getAlbumGraphJson(getDatabase().db)) as GraphData;
  return <SimilarityGraph initial={initial} />;
}
