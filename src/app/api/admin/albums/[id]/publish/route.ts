import { and, eq, inArray, sql } from "drizzle-orm";

import { getDatabase } from "@/db";
import { albums, inProgressTracks, listenEvents, tracks } from "@/db/schema";
import { albumProgress, isRecordId } from "@/lib/admin-dashboard";
import { adminJson, requireAdminApi, requireSameOrigin } from "@/lib/auth";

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
    }).from(inProgressTracks).where(eq(inProgressTracks.albumId, id));
    const catalogTracks = await tx.select({
      spotifyId: tracks.spotifyId,
      discNumber: tracks.discNumber,
      trackNumber: tracks.trackNumber,
    }).from(tracks).where(eq(tracks.albumId, id));
    const progress = albumProgress(tracked, album.totalTracks, catalogTracks);

    await tx.insert(listenEvents).values({
      albumId: album.id,
      source: "manual",
      listenedAt: now,
      tracksPlayed: tracked.length ? progress.tracksPlayed : null,
      totalTracks: progress.totalTracks || null,
      completionRatio: tracked.length ? progress.completionRatio : null,
    });
    await tx.delete(inProgressTracks).where(eq(inProgressTracks.albumId, id));

    return { album };
  });

  if (result.album) return adminJson({ album: result.album });
  return result.status === 404
    ? adminJson({ error: "Album not found." }, 404)
    : adminJson({ error: "This album is already published." }, 409);
}
