import type { Json } from "@/components/public/types";
import type { fetchExternalDiscovery } from "@/lib/enrichment/discovery";
import type { AlbumGraph, CompactAlbumGraph, getSimilarAlbums, searchByClapVibe, SimilarityMode } from "@/lib/similarity";

export type CompactGraphData = CompactAlbumGraph;
export type GraphData = {
  nodes: CompactAlbumGraph["nodes"];
  edges: { source: string; target: string; similarity: number }[];
  modelCoverage: CompactAlbumGraph["modelCoverage"];
};
export type GraphAlbum = GraphData["nodes"][number];
export type FullGraphData = Json<AlbumGraph>;

export function unpackCompactGraph(compact: CompactAlbumGraph): GraphData {
  const edges: GraphData["edges"] = [];
  for (const [s, t, similarity] of compact.edges) {
    const a = compact.nodes[s];
    const b = compact.nodes[t];
    if (a && b) edges.push({ source: a.id, target: b.id, similarity });
  }
  return { nodes: compact.nodes, edges, modelCoverage: compact.modelCoverage };
}
export type SimilarMatch = Json<NonNullable<Awaited<ReturnType<typeof getSimilarAlbums>>>>[number];
export type VibeResult = Json<Awaited<ReturnType<typeof searchByClapVibe>>>;
export type Release = Json<Awaited<ReturnType<typeof fetchExternalDiscovery>>>[number];
export type Mode = SimilarityMode;

export const modes: { value: Mode; label: string; detail: string }[] = [
  { value: "hybrid", label: "Hybrid", detail: "80% EffNet, 20% Metadata when both are available" },
  { value: "effnet", label: "EffNet", detail: "Discogs-EffNet audio style" },
  { value: "clap", label: "CLAP", detail: "CLAP audio–text space" },
  { value: "metadata", label: "Metadata", detail: "Genres, artists and notes" },
];

export type Discovery = { status: "loading" } | { status: "ready"; releases: Release[] } | { status: "error"; message: string };
export type AddState =
  | { status: "saving" }
  | { status: "added"; slug: string; note: string | null }
  | { status: "auth" }
  | { status: "error"; message: string };

export function statusName(status: GraphAlbum["status"]) {
  return status === "listen_to" ? "Listen-to" : status === "pending_review" ? "Pending review" : "Reviewed";
}

export function safeHttps(url: string | null | undefined) {
  return url?.startsWith("https://") ? url : null;
}
