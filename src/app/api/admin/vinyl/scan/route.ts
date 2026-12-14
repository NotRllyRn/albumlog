import { getDatabase } from "@/db";
import { adminJson, requireAdminApi, requireSameOrigin } from "@/lib/auth";
import { CmsError } from "@/lib/cms-api";
import { discogsConfigured } from "@/lib/enrichment/discogs";
import { getVinylVisionConfig } from "@/lib/enrichment/vinyl-vision";
import { createVinylScanDraft, runVinylScanIdentification } from "@/lib/vinyl";
import { readVinylPhotoUploads } from "@/lib/vinyl-upload";

export async function POST(request: Request) {
  const blocked = (await requireAdminApi()) ?? requireSameOrigin(request);
  if (blocked) return blocked;

  if (!getVinylVisionConfig().configured) {
    return adminJson({
      error: "Vinyl sleeve vision is not configured. Set VINYL_VISION_BASE_URL and VINYL_VISION_API_KEY.",
    }, 503);
  }
  if (!discogsConfigured()) {
    return adminJson({ error: "Discogs credentials are not configured." }, 503);
  }

  const contentType = request.headers.get("content-type") ?? "";
  if (!/^multipart\/form-data\s*;/i.test(contentType)) {
    return adminJson({ error: "Content-Type must be multipart/form-data." }, 415);
  }

  let photos: Buffer[];
  try {
    photos = await readVinylPhotoUploads(request, contentType);
  } catch (error) {
    if (error instanceof CmsError) return adminJson({ error: error.message }, error.status);
    return adminJson({ error: "Invalid photo upload." }, 400);
  }

  try {
    const { db } = getDatabase();
    const { album, jpegBuffers } = await createVinylScanDraft(db, photos);
    // Run vision + Discogs identification in the background so closing the phone tab never loses progress.
    void runVinylScanIdentification(db, album.id, jpegBuffers).catch((err) => {
      console.error("Background vinyl scan identification failed", err);
    });
    return adminJson({ album }, 201);
  } catch (error) {
    if (error instanceof CmsError) return adminJson({ error: error.message }, error.status);
    const message = error instanceof Error ? error.message : "Could not save vinyl sleeve photos.";
    return adminJson({ error: message }, 400);
  }
}
