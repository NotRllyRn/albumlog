import { z } from "zod";

import { getDatabase } from "@/db";
import { isRecordId } from "@/lib/admin-dashboard";
import { adminJson } from "@/lib/auth";
import { cmsResponse, guardCms, readCmsInput } from "@/lib/cms-api";
import { notifyAlbumPendingReview } from "@/lib/discord";
import { discogsConfigured } from "@/lib/enrichment/discogs";
import { getVinylVisionConfig } from "@/lib/enrichment/vinyl-vision";
import {
  applyVinylPressingToDraft,
  dismissVinylScan,
  retryVinylScanFromStoredPhotos,
} from "@/lib/vinyl";

const scanActionInput = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("apply"),
    discogsId: z.string().trim().regex(/^\d+$/, "Invalid Discogs release ID."),
    existingAlbumId: z.string().refine(isRecordId, "Invalid album ID.").nullable().optional(),
    startMode: z.enum(["in_progress", "pending_review"]).default("in_progress"),
  }),
  z.strictObject({
    action: z.literal("retry"),
  }),
  z.strictObject({
    action: z.literal("dismiss"),
  }),
]);

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const blocked = await guardCms(request, "json");
  if (blocked) return blocked;

  const { id } = await params;
  if (!isRecordId(id)) return adminJson({ error: "Invalid album ID." }, 400);

  const body = await readCmsInput(request, scanActionInput);
  if (!body.ok) return body.response;

  if (body.data.action === "dismiss") {
    return cmsResponse(async () => {
      const { db } = getDatabase();
      await dismissVinylScan(db, id);
      return { ok: true };
    });
  }

  if (body.data.action === "retry") {
    if (!getVinylVisionConfig().configured) {
      return adminJson({ error: "Vinyl sleeve vision is not configured." }, 503);
    }
    if (!discogsConfigured()) {
      return adminJson({ error: "Discogs credentials are not configured." }, 503);
    }
    return cmsResponse(async () => {
      const { db } = getDatabase();
      const started = await retryVinylScanFromStoredPhotos(db, id);
      void started.run().catch((err) => {
        console.error("Background vinyl scan retry failed", err);
      });
      return { ok: true, status: "identifying" };
    });
  }

  if (!discogsConfigured()) {
    return adminJson({ error: "Discogs credentials are not configured." }, 503);
  }
  const applyData = body.data;
  return cmsResponse(async () => {
    const { db } = getDatabase();
    const result = await applyVinylPressingToDraft(db, {
      draftAlbumId: id,
      discogsId: applyData.discogsId,
      existingAlbumId: applyData.existingAlbumId,
      startMode: applyData.startMode,
    });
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
      mergedIntoExisting: result.mergedIntoExisting,
      loggedSpin: result.loggedSpin,
    };
  });
}
