import { and, desc, eq, isNotNull, sql } from "drizzle-orm";
import { z } from "zod";

import { getDatabase } from "@/db";
import { albumArtists, albums, artists } from "@/db/schema";
import { isRecordId } from "@/lib/admin-dashboard";
import { guardCms, invalidId, readCmsInput, CmsError, type IdContext } from "@/lib/cms-api";
import { downloadImage } from "@/lib/enrichment/media-download";
import { resolveSpotifyArtistArtwork } from "@/lib/enrichment/spotify-artwork";
import { mediaUrl } from "@/lib/media-path";
import { getSpotifyClient } from "@/lib/spotify";
import { spotifyAdminResponse } from "@/lib/spotify-admin";

const input = z.discriminatedUnion("apply", [
  z.strictObject({ apply: z.literal(false) }),
  z.strictObject({ apply: z.literal(true), imageUrl: z.string().max(2048), revision: z.string().max(64) }),
]);

export async function POST(request: Request, { params }: IdContext) {
  const blocked = await guardCms(request, "json");
  if (blocked) return blocked;

  const { id } = await params;
  if (!isRecordId(id)) return invalidId("artist");

  const parsed = await readCmsInput(request, input);
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;

  return spotifyAdminResponse(async () => {
    const { db } = getDatabase();
    const [artist] = await db.select({
      name: artists.name, spotifyId: artists.spotifyId, imagePath: artists.imagePath, imageUrl: artists.imageUrl,
      revision: sql<string>`${artists.updatedAt}::text`,
    }).from(artists).where(eq(artists.id, id));
    if (!artist) throw new CmsError("Artist not found.", 404);

    const changed = () => new CmsError("Artist artwork changed. Fetch artwork again to review the latest version.", 409);
    if (body.apply && body.revision !== artist.revision) throw changed();

    const linkedAlbums = artist.spotifyId ? [] : await db.select({ spotifyId: albums.spotifyId })
      .from(albumArtists)
      .innerJoin(albums, eq(albumArtists.albumId, albums.id))
      .where(and(eq(albumArtists.artistId, id), isNotNull(albums.spotifyId)))
      .orderBy(desc(albums.lastListenedAt), desc(albums.updatedAt))
      .limit(5);
    const linkedSpotifyIds = linkedAlbums.flatMap((row) => row.spotifyId ? [row.spotifyId] : []);

    const resolved = await resolveSpotifyArtistArtwork(artist, getSpotifyClient(), linkedSpotifyIds);
    const candidateUrl = resolved.imageUrl;
    if (!candidateUrl) throw new CmsError("No Spotify artwork found for this artist.", 404);
    if (body.apply && body.imageUrl !== candidateUrl) throw changed();
    if (!body.apply && (artist.imagePath || artist.imageUrl)) {
      return { preview: {
        candidateUrl,
        currentUrl: mediaUrl(artist.imagePath) ?? artist.imageUrl,
        revision: artist.revision,
      } };
    }

    const imagePath = await downloadImage(candidateUrl).catch(() => null);
    if (!imagePath) throw new CmsError("Spotify artwork could not be stored. Try again.", 502);

    const [updated] = await db.update(artists).set({
      imagePath,
      imageUrl: candidateUrl,
      ...(!artist.spotifyId && resolved.spotifyId ? { spotifyId: resolved.spotifyId } : {}),
      pendingImageUrl: null,
      pendingImageDetectedAt: null,
      updatedAt: new Date(),
    }).where(and(
      eq(artists.id, id),
      sql`${artists.updatedAt} = ${artist.revision}::timestamptz`,
    )).returning({ imagePath: artists.imagePath, imageUrl: artists.imageUrl, spotifyId: artists.spotifyId });
    if (!updated) throw changed();
    return { artist: updated };
  });
}
