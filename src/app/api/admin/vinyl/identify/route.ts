import { getDatabase } from "@/db";
import { adminJson, requireAdminApi, requireSameOrigin } from "@/lib/auth";
import { CmsError } from "@/lib/cms-api";
import { discogsConfigured } from "@/lib/enrichment/discogs";
import {
  findVinylCandidatesForExtraction,
  getVinylVisionConfig,
  identifyVinylFromImages,
} from "@/lib/enrichment/vinyl-vision";
import { attachCatalogMatches } from "@/lib/vinyl";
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
    const extracted = await identifyVinylFromImages(photos);
    const candidates = await findVinylCandidatesForExtraction(extracted);
    const { db } = getDatabase();
    return adminJson({
      extracted,
      candidates: await attachCatalogMatches(db, candidates),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not identify vinyl sleeve.";
    return adminJson({ error: message }, 502);
  }
}
