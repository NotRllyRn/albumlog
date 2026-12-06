import { z } from "zod";

import { getDatabase } from "@/db";
import { isRecordId } from "@/lib/admin-dashboard";
import { adminJson, readBoundedJson, requireJsonContentType } from "@/lib/auth";
import { guardCms } from "@/lib/cms-api";
import { ArtistNotFound, checkArtistArtworkUpdates } from "@/lib/enrichment/artist-artwork";
import { fetchSpotifyArtistImage } from "@/lib/enrichment/spotify-artwork";
import { isSpotifyError } from "@/lib/spotify";
import { spotifyAdminError } from "@/lib/spotify-admin";

const input = z.strictObject({ artistId: z.string().refine(isRecordId).optional() });

export async function POST(request: Request) {
  const blocked = await guardCms(request, "write");
  if (blocked) return blocked;

  let options = {};
  if (request.body) {
    const wrongType = requireJsonContentType(request);
    if (wrongType) return wrongType;
    const parsed = await readBoundedJson(request);
    if (!parsed.ok) return parsed.response;
    const result = input.safeParse(parsed.data);
    if (!result.success) return adminJson({ error: "Expected optional artist UUID." }, 400);
    options = result.data;
  }

  try {
    return adminJson(await checkArtistArtworkUpdates(getDatabase().db, fetchSpotifyArtistImage, options));
  } catch (error) {
    if (error instanceof ArtistNotFound) return adminJson({ error: error.message }, 404);
    if (isSpotifyError(error)) return spotifyAdminError(error);
    throw error;
  }
}
