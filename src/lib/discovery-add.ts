import { and, asc, eq, exists, getTableColumns, or, sql } from "drizzle-orm";
import { z } from "zod";

import { getDatabase } from "@/db";
import { albumArtists, albums, artists, externalDiscoveryCache, jobs } from "@/db/schema";
import { resolveArtist } from "@/lib/admin-cms";
import { isRecordId } from "@/lib/admin-dashboard";
import { CmsError } from "@/lib/cms-api";
import type { Transaction } from "@/lib/enrichment/catalog";
import { publicAlbum } from "@/lib/public-albums";
import { runWithSpotifyLibrary } from "@/lib/scheduler";
import { claimSlug } from "@/lib/slug";
import { isSpotifyAlbumId, isSpotifyError } from "@/lib/spotify";
import { queueListeningJobs } from "@/lib/tracker";

export const discoveryAddInput = z.strictObject({
  discoveryId: z.string().refine(isRecordId, "Invalid UUID."),
  spotifyId: z.string().refine(isSpotifyAlbumId, "Invalid Spotify album ID.").optional(),
  saveToSpotify: z.boolean().default(false),
});

const addedAlbumFields = {
  id: albums.id, slug: albums.slug, title: albums.title, status: albums.status,
  spotifyId: albums.spotifyId, hidden: albums.hidden,
};

function lookupRelease(
  tx: Transaction, discovery: typeof externalDiscoveryCache.$inferSelect, mbid: string | null,
) {
  const sameMbid = mbid ? sql`lower(${albums.mbid}) = ${mbid}` : undefined;
  const sameName = and(
    sql`lower(${albums.title}) = lower(${discovery.title})`,
    exists(tx.select({ id: artists.id }).from(albumArtists).innerJoin(artists, eq(albumArtists.artistId, artists.id))
      .where(and(eq(albumArtists.albumId, albums.id), sql`lower(${artists.name}) = lower(${discovery.artistName})`))),
  );
  return tx.select(addedAlbumFields).from(albums).where(or(sameMbid, sameName))
    .orderBy(sql`case when ${sameMbid ?? sql`false`} then 0 else 1 end`, asc(albums.id))
    .for("update").limit(1);
}

export async function addDiscoveryAlbum({ discoveryId, spotifyId, saveToSpotify }: z.infer<typeof discoveryAddInput>) {
  const { db } = getDatabase();
  const result = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('albumlog:discovery-add'))`);
    const [release] = await tx.select(getTableColumns(externalDiscoveryCache)).from(externalDiscoveryCache)
      .innerJoin(albums, eq(albums.id, externalDiscoveryCache.sourceAlbumId))
      .where(and(eq(externalDiscoveryCache.id, discoveryId), publicAlbum));
    if (!release) throw new CmsError("Discovery album not found.", 404);
    const mbid = typeof release.metadata.mbid === "string" && isRecordId(release.metadata.mbid)
      ? release.metadata.mbid.toLowerCase() : null;
    async function lookup() {
      const [match] = await lookupRelease(tx, release, mbid);
      if (spotifyId) {
        const [owner] = await tx.select({ id: albums.id }).from(albums)
          .where(eq(albums.spotifyId, spotifyId)).for("update");
        if (owner && owner.id !== match?.id) throw new CmsError("This Spotify ID belongs to a different album.", 409);
      }
      return match;
    }
    const existing = await lookup();
    if (saveToSpotify && !isSpotifyAlbumId(spotifyId ?? existing?.spotifyId)) {
      throw new CmsError("Saving to Spotify requires a valid Spotify album ID.");
    }

    const { album, created } = existing ? { album: existing, created: false } :
      await claimSlug(release.title, "album", async (slug) => {
        const [album] = await tx.insert(albums).values({
          slug, title: release.title, status: "listen_to", coverUrl: release.coverUrl, mbid, spotifyId,
          lastfmUrl: release.provider === "lastfm" ? release.externalUrl : null,
          spotifyUrl: spotifyId ? `https://open.spotify.com/album/${spotifyId}` : null,
        }).onConflictDoNothing().returning(addedAlbumFields);
        if (album) return { album, created: true };
        const match = await lookup();
        if (match) return { album: match, created: false };
      });

    if (album.hidden) throw new CmsError("This album already exists and is hidden.", 409);
    if (spotifyId && album.spotifyId && spotifyId !== album.spotifyId) {
      throw new CmsError("This album already has a different Spotify ID.", 409);
    }

    const linkedSpotify = spotifyId && !album.spotifyId ? spotifyId : null;
    if (linkedSpotify) {
      await tx.update(albums).set({
        spotifyId: linkedSpotify, spotifyUrl: `https://open.spotify.com/album/${linkedSpotify}`, updatedAt: new Date(),
      }).where(eq(albums.id, album.id));
      album.spotifyId = linkedSpotify;
    }
    if (created) {
      const artistId = await resolveArtist(tx, { name: release.artistName }, false);
      await tx.insert(albumArtists).values({ albumId: album.id, artistId, position: 0 });
    }
    if (created || linkedSpotify) {
      await tx.insert(jobs).values({ type: "recompute_metadata_vec", payload: { albumId: album.id } });
      await queueListeningJobs(tx, album.id, true);
    }
    return { album: { id: album.id, slug: album.slug, title: album.title, status: album.status, spotifyId: album.spotifyId }, created };
  });

  if (!saveToSpotify) return { ...result, spotifySaved: false };
  try {
    await runWithSpotifyLibrary((spotify) => spotify.saveAlbumsToLibrary([result.album.spotifyId!]));
    return { ...result, spotifySaved: true };
  } catch (error) {
    if (!isSpotifyError(error)) throw error;
    return { ...result, spotifySaved: false, spotifyError: error.message };
  }
}
