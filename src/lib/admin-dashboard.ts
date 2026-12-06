import { and, asc, desc, eq, inArray, isNotNull, ne, sql } from "drizzle-orm";
import { cache } from "react";

import { getDatabase } from "@/db";
import {
  albumArtists, albums, appSettings, artists, inProgressTracks, jobs, lists,
  playbackState, posts, tracks,
} from "@/db/schema";

export const adminAlbumFields = {
  id: albums.id,
  title: albums.title,
  artistName: sql<string | null>`(
    select string_agg(a.name, ', ' order by aa.position, a.name)
    from ${albumArtists} aa join ${artists} a on a.id = aa.artist_id
    where aa.album_id = albums.id
  )`,
  coverUrl: albums.coverUrl,
  coverPath: albums.coverPath,
  status: albums.status,
};

type TrackedTrack = Pick<typeof inProgressTracks.$inferSelect, "playedMs" | "durationMs" | "completed"> & {
  trackSpotifyId?: string;
};

export type CatalogTrackSlot = {
  spotifyId: string | null;
  discNumber: number;
  trackNumber: number;
};

export function albumProgress(
  tracked: TrackedTrack[],
  knownTotal: number | null,
  catalogTracks?: CatalogTrackSlot[],
) {
  const fractionOf = (track: TrackedTrack) =>
    track.completed ? 1 : track.durationMs > 0 ? Math.max(0, Math.min(track.playedMs / track.durationMs, 1)) : 0;

  const maxCatalogTrackNum = catalogTracks && catalogTracks.length > 0 && catalogTracks.every((t) => t.discNumber === 1)
    ? Math.max(...catalogTracks.map((t) => t.trackNumber))
    : 0;
  const totalTracks = Math.max(knownTotal ?? 0, catalogTracks?.length ?? 0, maxCatalogTrackNum, tracked.length);
  const tracksPlayed = tracked.filter((track) => track.completed).length;

  const slots = new Array<number>(totalTracks).fill(0);
  const occupied = new Array<boolean>(totalTracks).fill(false);

  if (catalogTracks && catalogTracks.length > 0) {
    const singleDisc = catalogTracks.every((t) => t.discNumber === 1);
    const reserved = new Array<boolean>(totalTracks).fill(false);
    const slotBySpotifyId = new Map<string, number>();
    catalogTracks.forEach((t, idx) => {
      const slot = singleDisc && t.trackNumber >= 1 && t.trackNumber <= totalTracks ? t.trackNumber - 1 : idx;
      if (slot >= 0 && slot < totalTracks) {
        reserved[slot] = true;
        if (t.spotifyId) slotBySpotifyId.set(t.spotifyId, slot);
      }
    });

    const unmatched: number[] = [];
    for (const t of tracked) {
      const fraction = fractionOf(t);
      const slot = t.trackSpotifyId ? slotBySpotifyId.get(t.trackSpotifyId) : undefined;
      if (slot !== undefined && !occupied[slot]) {
        slots[slot] = fraction;
        occupied[slot] = true;
      } else {
        unmatched.push(fraction);
      }
    }
    for (const fraction of unmatched) {
      let empty = occupied.findIndex((used, i) => !used && !reserved[i]);
      if (empty === -1) empty = occupied.indexOf(false);
      if (empty !== -1) {
        slots[empty] = fraction;
        occupied[empty] = true;
      }
    }
  } else {
    tracked.forEach((t, idx) => {
      if (idx < totalTracks) slots[idx] = fractionOf(t);
    });
  }

  const completionRatio = totalTracks
    ? slots.reduce((sum, fraction) => sum + fraction, 0) / totalTracks
    : 0;

  return { totalTracks, tracksPlayed, trackProgress: slots, completionRatio };
}

export const getPlaybackOverview = cache(async function getPlaybackOverview() {
  const { db } = getDatabase();
  const [playbackRows, pollerSettings] = await Promise.all([
    db.select({
      albumId: playbackState.albumId,
      albumTitle: albums.title,
      trackTitle: sql<string | null>`(
        select ${tracks.title} from ${tracks}
        where ${tracks.albumId} = ${playbackState.albumId}
          and ${tracks.spotifyId} = ${playbackState.trackSpotifyId}
        order by ${tracks.discNumber}, ${tracks.trackNumber} limit 1
      )`,
      isPlaying: playbackState.isPlaying,
      lastPolledAt: playbackState.lastPolledAt,
    }).from(playbackState).leftJoin(albums, eq(playbackState.albumId, albums.id))
      .where(eq(playbackState.singleton, true)),
    db.select({ value: appSettings.value }).from(appSettings)
      .where(eq(appSettings.key, "spotify_polling_enabled")),
  ]);

  const playback = playbackRows.at(0) ?? null;
  const pollerSetting = pollerSettings.at(0);
  const enabled = typeof pollerSetting?.value === "boolean"
    ? pollerSetting.value
    : process.env.SPOTIFY_POLLING_ENABLED === "true";

  return {
    playback,
    enabled,
    live: !!(enabled && playback?.lastPolledAt &&
      Date.now() - playback.lastPolledAt.getTime() < 90_000),
  };
});

export async function getDashboardData() {
  const { db } = getDatabase();
  const statusFilter = inArray(albums.status, ["in_progress", "pending_review"]);
  const [
    albumRows, tracked, inProgressAlbumTracks, pendingArtistArtwork, jobGroups, audioJobRows, statusCounts, [catalogCounts], poller,
  ] = await Promise.all([
    db.select({
      ...adminAlbumFields,
      rating: albums.rating,
      listenCount: albums.listenCount,
      lastListenedAt: albums.lastListenedAt,
      totalTracks: albums.totalTracks,
      tracklistCount: sql<number>`(
        select count(*)::int from ${tracks} t where t.album_id = albums.id
      )`,
      lockedFieldCount: sql<number>`(
        select count(distinct case
          when field.key in ('cover', 'coverUrl', 'coverPath') then 'cover'
          else field.key
        end)::int from jsonb_each(${albums.lockedFields}) as field
        where field.value = 'true'::jsonb
      )`,
      hasMetadataVec: sql<boolean>`${albums.metadataVec} is not null`,
      hasAudioVecs: sql<boolean>`${albums.effnetVec} is not null
        and ${albums.clapVec} is not null and ${albums.mertVec} is not null`,
    }).from(albums).where(statusFilter).orderBy(
      sql`case when ${albums.status} = 'pending_review' then ${albums.lastListenedAt} end desc nulls last`,
      asc(albums.lastListenedAt),
      asc(albums.id),
    ),
    db.select({
      albumId: inProgressTracks.albumId,
      completed: inProgressTracks.completed,
      durationMs: inProgressTracks.durationMs,
      playedMs: inProgressTracks.playedMs,
      trackSpotifyId: inProgressTracks.trackSpotifyId,
    }).from(inProgressTracks).innerJoin(albums, eq(inProgressTracks.albumId, albums.id))
      .where(eq(albums.status, "in_progress")),
    db.select({
      albumId: tracks.albumId,
      spotifyId: tracks.spotifyId,
      discNumber: tracks.discNumber,
      trackNumber: tracks.trackNumber,
    }).from(tracks).innerJoin(albums, eq(tracks.albumId, albums.id))
      .where(eq(albums.status, "in_progress"))
      .orderBy(asc(tracks.discNumber), asc(tracks.trackNumber), asc(tracks.id)),
    db.select({
      id: artists.id,
      name: artists.name,
      imageUrl: artists.imageUrl,
      imagePath: artists.imagePath,
      pendingImageUrl: sql<string>`${artists.pendingImageUrl}`,
      pendingImageDetectedAt: artists.pendingImageDetectedAt,
      imageLocked: sql<boolean>`coalesce(${artists.lockedFields}->'image' = 'true'::jsonb, false)`,
    }).from(artists).where(isNotNull(artists.pendingImageUrl)).orderBy(
      desc(artists.pendingImageDetectedAt), asc(artists.id),
    ),
    db.select({
      status: jobs.status,
      count: sql<number>`count(*)::int`,
      audioCount: sql<number>`count(*) filter (where ${jobs.type} = 'embed_audio')::int`,
      lastArtworkCheck: sql<string | null>`max(${jobs.updatedAt})
        filter (where ${jobs.type} = 'check_artist_artwork' and ${jobs.status} = 'completed')::text`,
    }).from(jobs).groupBy(jobs.status),
    db.select({
      id: jobs.id,
      status: jobs.status,
      attempts: jobs.attempts,
      lastError: jobs.lastError,
      updatedAt: jobs.updatedAt,
      albumId: albums.id,
      albumTitle: albums.title,
    }).from(jobs)
      .leftJoin(albums, sql`${albums.id}::text = ${jobs.payload}->>'albumId'`)
      .where(and(eq(jobs.type, "embed_audio"), ne(jobs.status, "completed")))
      .orderBy(
        sql`case ${jobs.status} when 'failed' then 0 when 'running' then 1 else 2 end`,
        desc(jobs.updatedAt),
        asc(jobs.id),
      )
      .limit(40),
    db.select({
      status: albums.status,
      count: sql<number>`count(*)::int`,
    }).from(albums).groupBy(albums.status),
    db.select({
      artists: sql<number>`(select count(*)::int from ${artists})`,
      lists: sql<number>`(select count(*)::int from ${lists})`,
      posts: sql<number>`(select count(*)::int from ${posts})`,
    }).from(sql`(values (1)) as totals(n)`),
    getPlaybackOverview(),
  ]);

  const trackedByAlbum = new Map<string, TrackedTrack[]>();
  for (const track of tracked) {
    const existing = trackedByAlbum.get(track.albumId);
    if (existing) existing.push(track);
    else trackedByAlbum.set(track.albumId, [track]);
  }
  const catalogSlotsByAlbum = new Map<string, CatalogTrackSlot[]>();
  for (const t of inProgressAlbumTracks) {
    const slot: CatalogTrackSlot = {
      spotifyId: t.spotifyId,
      discNumber: t.discNumber,
      trackNumber: t.trackNumber,
    };
    const list = catalogSlotsByAlbum.get(t.albumId);
    if (list) list.push(slot);
    else catalogSlotsByAlbum.set(t.albumId, [slot]);
  }
  const albumCount = (status: typeof albums.$inferSelect.status) =>
    statusCounts.find((row) => row.status === status)?.count ?? 0;
  const pendingJobs = jobGroups.find((row) => row.status === "pending");
  const runningJobs = jobGroups.find((row) => row.status === "running");
  const failedJobs = jobGroups.find((row) => row.status === "failed");
  const completedJobs = jobGroups.find((row) => row.status === "completed");
  const lastArtworkCheck = completedJobs?.lastArtworkCheck;
  const withTrackCount = (row: typeof albumRows[number]) => ({
    ...row,
    totalTracks: Math.max(row.totalTracks ?? 0, row.tracklistCount),
  });

  return {
    inProgress: albumRows.filter((row) => row.status === "in_progress").map((row) => ({
      ...row,
      ...albumProgress(
        trackedByAlbum.get(row.id) ?? [],
        withTrackCount(row).totalTracks,
        catalogSlotsByAlbum.get(row.id),
      ),
    })),
    pendingReview: albumRows.filter((row) => row.status === "pending_review").map(withTrackCount),
    pendingArtistArtwork,
    audioJobs: audioJobRows,
    jobsSummary: {
      pending: pendingJobs?.count ?? 0,
      running: runningJobs?.count ?? 0,
      failed: failedJobs?.count ?? 0,
      audioPending: pendingJobs?.audioCount ?? 0,
      audioRunning: runningJobs?.audioCount ?? 0,
      audioFailed: failedJobs?.audioCount ?? 0,
      audioCompleted: completedJobs?.audioCount ?? 0,
      lastArtworkCheck: lastArtworkCheck ? new Date(lastArtworkCheck) : null,
      ...poller,
    },
    counts: {
      reviewed: albumCount("reviewed"),
      listenTo: albumCount("listen_to"),
      pendingReview: albumCount("pending_review"),
      inProgress: albumCount("in_progress"),
      ...catalogCounts,
    },
  };
}

export type AdminDashboardData = Awaited<ReturnType<typeof getDashboardData>>;

export const isRecordId = (id: string) => id.length === 36 && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id);
