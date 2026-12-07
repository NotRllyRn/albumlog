import type { Metadata } from "next";

import { DuplicatesManager } from "@/components/admin/duplicates-manager";
import { getDatabase } from "@/db";
import { getDuplicateReview } from "@/lib/admin-duplicates";
import { requireAdminPage } from "@/lib/auth";
import { getLikedUnloggedReport } from "@/lib/liked-unlogged";

export const metadata: Metadata = { title: "Duplicate editions" };

export default async function AdminDuplicatesPage() {
  await requireAdminPage();
  const [review, liked] = await Promise.all([getDuplicateReview(), getLikedUnloggedReport(getDatabase().db)]);
  const likedMatches = liked.items.filter(({ potentialDuplicates }) => potentialDuplicates.length)
    .map(({ spotifyId, title, artistNames, coverUrl, releaseDate, likedTracks, potentialDuplicates }) => ({
      spotifyId, title, artistNames, coverUrl, releaseDate, likedTracks, potentialDuplicates,
    }));
  return <DuplicatesManager initialReview={review} initialLikedMatches={likedMatches} />;
}
