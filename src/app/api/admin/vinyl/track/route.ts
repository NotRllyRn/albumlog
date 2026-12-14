import { z } from "zod";

import { getDatabase } from "@/db";
import { isRecordId } from "@/lib/admin-dashboard";
import { adminJson } from "@/lib/auth";
import { cmsResponse, guardCms, readCmsInput } from "@/lib/cms-api";
import { notifyAlbumPendingReview } from "@/lib/discord";
import { discogsConfigured } from "@/lib/enrichment/discogs";
import { startVinylTracking } from "@/lib/vinyl";

const trackInput = z.strictObject({
  discogsId: z.string().trim().regex(/^\d+$/, "Invalid Discogs release ID."),
  existingAlbumId: z.string().refine(isRecordId, "Invalid album ID.").nullable().optional(),
  startMode: z.enum(["in_progress", "pending_review"]).default("in_progress"),
});

export async function POST(request: Request) {
  const blocked = await guardCms(request, "json");
  if (blocked) return blocked;
  if (!discogsConfigured()) {
    return adminJson({ error: "Discogs credentials are not configured." }, 503);
  }

  const body = await readCmsInput(request, trackInput);
  if (!body.ok) return body.response;

  return cmsResponse(async () => {
    const { db } = getDatabase();
    const result = await startVinylTracking(db, body.data);
    if (result.becamePendingReview) {
      await notifyAlbumPendingReview({
        albumId: result.album.id,
        title: result.album.title,
        artistName: result.artistName,
        coverUrl: result.album.coverUrl,
      });
    }
    return {
      album: {
        id: result.album.id,
        title: result.album.title,
        slug: result.album.slug,
        status: result.album.status,
      },
      created: result.created,
      loggedSpin: result.loggedSpin,
    };
  });
}
