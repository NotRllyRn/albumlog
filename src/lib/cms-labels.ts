import type { AlbumDetail } from "@/lib/admin-cms";

export const statusLabels = {
  listen_to: "Listen to",
  in_progress: "In progress",
  pending_review: "Pending review",
  reviewed: "Reviewed",
} satisfies Record<AlbumDetail["status"], string>;

export const releaseTypeLabels = {
  album: "Album", ep: "EP", single: "Single", compilation: "Compilation", live: "Live", other: "Other",
} satisfies Record<AlbumDetail["releaseType"], string>;
