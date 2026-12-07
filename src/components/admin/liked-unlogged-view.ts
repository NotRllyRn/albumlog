import type { LikedUnloggedItem } from "@/lib/liked-unlogged";

export const filters = [
  { value: "albums", label: "Albums + queued releases" },
  { value: "queued", label: "Queued only" },
  { value: "three", label: "3+ liked tracks" },
  { value: "duplicates", label: "Has potential duplicate" },
  { value: "all", label: "All releases" },
] as const;

export type Filter = (typeof filters)[number]["value"];
export type LikedView = { tab: "items" | "dismissed"; filter: Filter };

type Filterable = Pick<LikedUnloggedItem, "albumType" | "inCatalogAlbum" | "catalogConflict" | "likedTracks" | "potentialDuplicates">;
type ReviewLists = Record<LikedView["tab"], (Filterable & Pick<LikedUnloggedItem, "spotifyId">)[]>;

export function matchesFilter(item: Filterable, filter: Filter) {
  const queued = item.inCatalogAlbum !== null || item.catalogConflict;
  switch (filter) {
    case "albums": return item.albumType === "album" || item.albumType === "compilation" || queued;
    case "queued": return queued;
    case "three": return item.likedTracks.length >= 3;
    case "duplicates": return item.potentialDuplicates.length > 0;
    case "all": return true;
  }
}

export function likedAnchorView(report: ReviewLists, hash: string): LikedView & { anchorId: string | null; missingAnchor: boolean } {
  if (hash.startsWith("#liked-")) {
    const id = hash.slice("#liked-".length);
    for (const tab of ["items", "dismissed"] as const) {
      const item = report[tab].find(({ spotifyId }) => spotifyId === id);
      if (item) return { tab, filter: matchesFilter(item, "albums") ? "albums" : "all", anchorId: hash.slice(1), missingAnchor: false };
    }
  }
  return { tab: "items", filter: "albums", anchorId: null, missingAnchor: hash.startsWith("#liked-") };
}
