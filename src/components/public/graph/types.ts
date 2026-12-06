import type { Json } from "@/components/public/types";
import type { fetchExternalDiscovery } from "@/lib/enrichment/discovery";
import type { getAlbumGraphData, getSimilarAlbums, searchByClapVibe, SimilarityMode } from "@/lib/similarity";

export type GraphData = Json<Awaited<ReturnType<typeof getAlbumGraphData>>>;
export type GraphAlbum = GraphData["nodes"][number];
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
