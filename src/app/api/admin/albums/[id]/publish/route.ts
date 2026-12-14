import { and, eq, inArray, sql } from "drizzle-orm";

import { getDatabase } from "@/db";
import { albums, appSettings, inProgressTracks, listenEvents, tracks } from "@/db/schema";
import { albumProgress, isRecordId } from "@/lib/admin-dashboard";
import { adminJson, requireAdminApi, requireSameOrigin } from "@/lib/auth";
import { notifyAlbumPendingReview } from "@/lib/discord";
import { albumCredits } from "@/lib/enrichment/catalog";
import { activeProgressEdition, livePlaybackKey } from "@/lib/spotify-progress";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const blocked = (await requireAdminApi()) ?? requireSameOrigin(request);
  if (blocked) return blocked;

  const { id } = await params;
  if (!isRecordId(id)) return adminJson({ error: "Invalid album ID." }, 400);

  const { db } = getDatabase();
  const now = new Date();
  const result = await db.transaction(async (tx) => {
    const [album] = await tx.update(albums).set({
      status: "pending_review",
      listenCount: sql`${albums.listenCount} + 1`,
      firstListenedAt: sql`coalesce(${albums.firstListenedAt}, ${now.toISOString()}::timestamptz)`,
      lastListenedAt: now,
      providerMeta: sql`${albums.providerMeta} - 'activeMedium'`,
      updatedAt: now,
    }).where(and(eq(albums.id, id), inArray(albums.status, ["listen_to", "in_progress"])))
      .returning({
        id: albums.id,
        title: albums.title,
        slug: albums.slug,
        status: albums.status,
        listenCount: albums.listenCount,
        firstListenedAt: albums.firstListenedAt,
        lastListenedAt: albums.lastListenedAt,
        totalTracks: albums.totalTracks,
        coverUrl: albums.coverUrl,
        spotifyId: albums.spotifyId,
        wasVinyl: sql<boolean>`(${albums.providerMeta}->>'activeMedium') = 'vinyl'`,
      });

    if (!album) {
      const [existing] = await tx.select({ id: albums.id }).from(albums).where(eq(albums.id, id));
      return { status: existing ? 409 : 404 };
    }

    const tracked = await tx.select({
      trackSpotifyId: inProgressTracks.trackSpotifyId,
      completed: inProgressTracks.completed,
      durationMs: inProgressTracks.durationMs,
      playedMs: inProgressTracks.playedMs,
      editionTotalTracks: inProgressTracks.editionTotalTracks,
      updatedAt: inProgressTracks.updatedAt,
    }).from(inProgressTracks).where(eq(inProgressTracks.albumId, id));
    const catalogTracks = await tx.select({
      id: tracks.id,
      spotifyId: tracks.spotifyId,
      position: tracks.position,
      discNumber: tracks.discNumber,
      trackNumber: tracks.trackNumber,
    }).from(tracks).where(eq(tracks.albumId, id)).orderBy(tracks.discNumber, tracks.trackNumber, tracks.id);
    const [livePlayback] = await tx.select({ value: appSettings.value }).from(appSettings).where(eq(appSettings.key, livePlaybackKey));
    const progress = albumProgress(tracked, album.totalTracks, catalogTracks, activeProgressEdition(livePlayback?.value, id));
    const isVinylListen = album.wasVinyl || (!album.spotifyId && catalogTracks.some((track) => Boolean(track.position)));

    await tx.insert(listenEvents).values({
      albumId: album.id,
      source: isVinylListen ? "vinyl" : "manual",
      listenedAt: now,
      tracksPlayed: tracked.length ? progress.tracksPlayed : null,
      totalTracks: progress.totalTracks || null,
      completionRatio: tracked.length ? progress.completionRatio : null,
    });
    await tx.delete(inProgressTracks).where(eq(inProgressTracks.albumId, id));

    const credits = await albumCredits(tx, album.id);
    const { spotifyId: _spotifyId, wasVinyl: _wasVinyl, ...publicAlbum } = album;
    void _spotifyId;
    void _wasVinyl;
    return { album: publicAlbum, artistName: credits.map(({ name }) => name).join(", ") };
  });

  if (result.album) {
    const { coverUrl, ...album } = result.album;
    await notifyAlbumPendingReview({ albumId: album.id, title: album.title, artistName: result.artistName, coverUrl });
    return adminJson({ album });
  }
  return result.status === 404
    ? adminJson({ error: "Album not found." }, 404)
    : adminJson({ error: "This album is already published." }, 409);
}
