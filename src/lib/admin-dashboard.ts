import { and, asc, desc, eq, inArray, isNotNull, like, ne, sql } from "drizzle-orm";
import { cache } from "react";

import { getDatabase } from "@/db";
import {
  albumArtists, albums, appSettings, artists, inProgressTracks, jobs, lists,
  playbackState, posts, tracks,
} from "@/db/schema";
import { activeProgressEdition, livePlaybackKey, splitProgressTrackId, type ActiveProgressEdition } from "@/lib/spotify-progress";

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
  editionTotalTracks?: number | null;
  updatedAt?: Date;
};

export type CatalogTrackSlot = {
  id?: string;
  spotifyId: string | null;
  discNumber: number;
  trackNumber: number;
};

export function albumProgress(
  tracked: TrackedTrack[],
  knownTotal: number | null,
  catalogTracks?: CatalogTrackSlot[],
  active?: ActiveProgressEdition,
) {
  const maxCatalogTrackNum = catalogTracks?.length && catalogTracks.every(({ discNumber }) => discNumber === 1)
    ? Math.max(...catalogTracks.map(({ trackNumber }) => trackNumber)) : 0;
  const catalogTotal = Math.max(knownTotal ?? 0, catalogTracks?.length ?? 0, maxCatalogTrackNum);
  const editions = Map.groupBy(tracked.map((track) => ({ track, ...splitProgressTrackId(track.trackSpotifyId) })), ({ edition }) => edition);
  const report = (edition: string, entries: Array<{ track: TrackedTrack; spotifyId?: string }>) => {
    const liveTotal = active?.edition === edition ? active.totalTracks : null;
    const latest = entries.map(({ track }) => track).filter(({ editionTotalTracks }) => (editionTotalTracks ?? 0) > 0)
      .sort((a, b) => (b.updatedAt?.getTime() ?? 0) - (a.updatedAt?.getTime() ?? 0))[0];
    const spotifyTotal = liveTotal ?? latest?.editionTotalTracks;
    return edition ? progressForEdition(entries, spotifyTotal ?? catalogTotal)
      : progressForEdition(entries, Math.max(catalogTotal, spotifyTotal ?? 0), catalogTracks, liveTotal == null);
  };
  const activeTracks = active ? editions.get(active.edition) : undefined;
  if (active && activeTracks) return report(active.edition, activeTracks);
  const reports = [...editions].map(([edition, entries]) => report(edition, entries));
  reports.sort((a, b) => b.completionRatio - a.completionRatio || b.tracksPlayed - a.tracksPlayed);
  return reports[0] ?? report(active?.edition ?? "", []);
}

function progressForEdition(
  edition: { track: TrackedTrack; spotifyId?: string }[],
  catalogTotal: number,
  catalogTracks?: CatalogTrackSlot[],
  preserveCompleted = false,
) {
  function fractionOf(track: TrackedTrack | undefined) {
    if (!track) return 0;
    if (track.completed) return 1;
    return track.durationMs > 0 ? Math.max(0, Math.min(track.playedMs / track.durationMs, 1)) : 0;
  }

  const compareProgress = (a: TrackedTrack, b: TrackedTrack) => Number(b.completed) - Number(a.completed) || fractionOf(b) - fractionOf(a);
  const unique = new Map<string | number, { track: TrackedTrack; spotifyId?: string }>();
  for (const [index, entry] of edition.entries()) {
    const key = entry.spotifyId || index;
    const previous = unique.get(key);
    if (!previous || compareProgress(entry.track, previous.track) < 0) unique.set(key, entry);
  }

  const totalTracks = preserveCompleted ? Math.max(catalogTotal, unique.size) : (catalogTotal || unique.size);
  const slots = new Array<TrackedTrack | undefined>(totalTracks).fill(undefined);
  const reserved = new Set<number>();
  const slotBySpotifyId = new Map<string, number>();
  const singleDisc = catalogTracks?.every(({ discNumber }) => discNumber === 1);
  catalogTracks?.forEach(({ id, spotifyId, trackNumber }, index) => {
    const slot = singleDisc && trackNumber >= 1 && trackNumber <= totalTracks ? trackNumber - 1 : index;
    if (slot >= totalTracks) return;
    reserved.add(slot);
    if (spotifyId) slotBySpotifyId.set(spotifyId, slot);
    if (id) slotBySpotifyId.set(`track:${id}`, slot);
  });

  const unmatched: TrackedTrack[] = [];
  for (const { track, spotifyId } of unique.values()) {
    const slot = spotifyId ? slotBySpotifyId.get(spotifyId) : undefined;
    if (slot === undefined) {
      unmatched.push(track);
    } else {
      const previous = slots[slot];
      if (!previous || compareProgress(track, previous) < 0) {
        slots[slot] = track;
        if (preserveCompleted && previous?.completed) unmatched.push(previous);
      } else if (preserveCompleted && track.completed) {
        unmatched.push(track);
      }
    }
  }
  const open = slots.flatMap((track, slot) => track ? [] : [slot]);
  open.sort((a, b) => Number(reserved.has(a)) - Number(reserved.has(b)));
  if (unmatched.length > open.length) unmatched.sort(compareProgress);
  open.forEach((slot, index) => { slots[slot] = unmatched[index]; });

  const trackProgress = slots.map(fractionOf);
  return {
    totalTracks, tracksPlayed: slots.filter((track) => track?.completed).length, trackProgress,
    completionRatio: totalTracks ? trackProgress.reduce((sum, fraction) => sum + fraction, 0) / totalTracks : 0,
  };
}

export const getPlaybackOverview = cache(async function getPlaybackOverview() {
  const { db } = getDatabase();
  const [playbackRows, pollerSettings] = await Promise.all([
    db.select({
      albumId: playbackState.albumId,
      albumTitle: albums.title,
      trackTitle: sql<string | null>`coalesce(
        (select ${tracks.title} from ${tracks}
          where ${tracks.albumId} = ${playbackState.albumId}
            and ${tracks.spotifyId} = ${playbackState.trackSpotifyId}
          order by ${tracks.discNumber}, ${tracks.trackNumber} limit 1),
        (select live.value->>'trackTitle' from ${appSettings} live
          where live.key = ${livePlaybackKey}
            and live.value->>'trackSpotifyId' = ${playbackState.trackSpotifyId}
            and (live.value->>'albumId') is not distinct from ${playbackState.albumId}::text)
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

export type BackfillStatus = {
  name: string;
  label: string;
  status: "running" | "completed" | "stopped";
  processed: number;
  total: number;
  detail: string;
  updatedAt: Date;
  active: boolean;
};

export type JobTypeCounts = {
  pending: number;
  running: number;
  failed: number;
  completed: number;
};

const backfillLabels: Record<string, string> = {
  previews: "Track previews",
  track_embeddings: "Track embeddings",
  audio_features: "Audio features",
};

const backfillStaleMs = 5 * 60_000;

export function parseBackfillStatuses(
  rows: ReadonlyArray<{ key: string; value: unknown; updatedAt: Date }>,
  nowMs = Date.now(),
): BackfillStatus[] {
  const result: BackfillStatus[] = [];
  for (const row of rows) {
    if (!row.key.startsWith("backfill:") || !row.value || typeof row.value !== "object") continue;
    const raw = row.value as Record<string, unknown>;
    const name = typeof raw.name === "string" && raw.name ? raw.name : row.key.slice("backfill:".length);
    const status = raw.status === "running" || raw.status === "completed" || raw.status === "stopped"
      ? raw.status : "stopped";
    const processed = typeof raw.processed === "number" && Number.isFinite(raw.processed) ? Math.max(0, Math.floor(raw.processed)) : 0;
    const total = typeof raw.total === "number" && Number.isFinite(raw.total) ? Math.max(0, Math.floor(raw.total)) : 0;
    const detail = typeof raw.detail === "string" ? raw.detail : "";
    const parsedTime = typeof raw.updatedAt === "string" ? new Date(raw.updatedAt) : null;
    const updatedAt = parsedTime && !Number.isNaN(parsedTime.getTime()) ? parsedTime : row.updatedAt;
    result.push({
      name,
      label: backfillLabels[name] ?? name,
      status,
      processed,
      total,
      detail,
      updatedAt,
      active: status === "running" && nowMs - updatedAt.getTime() < backfillStaleMs,
    });
  }
  return result;
}

export async function getDashboardData() {
  const { db } = getDatabase();
  const statusFilter = inArray(albums.status, ["in_progress", "pending_review"]);
  const [
    albumRows, tracked, inProgressAlbumTracks, pendingArtistArtwork, jobGroups, jobTypeGroups,
    audioJobRows, statusCounts, [catalogCounts], [albumCoverageRow], [trackCoverageRow],
    backfillRows, poller, [livePlayback],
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
        and ${albums.clapVec} is not null`,
      isVinyl: sql<boolean>`(${albums.providerMeta}->>'activeMedium') = 'vinyl'`,
      vinylScanStatus: sql<"identifying" | "ready" | "error" | null>`${albums.providerMeta}->'vinylScan'->>'status'`,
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
      editionTotalTracks: inProgressTracks.editionTotalTracks,
      updatedAt: inProgressTracks.updatedAt,
    }).from(inProgressTracks).innerJoin(albums, eq(inProgressTracks.albumId, albums.id))
      .where(eq(albums.status, "in_progress")),
    db.select({
      id: tracks.id,
      albumId: tracks.albumId,
      title: tracks.title,
      position: tracks.position,
      spotifyId: tracks.spotifyId,
      discNumber: tracks.discNumber,
      trackNumber: tracks.trackNumber,
      durationMs: tracks.durationMs,
      previewUrl: tracks.previewUrl,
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
      type: jobs.type,
      status: jobs.status,
      count: sql<number>`count(*)::int`,
    }).from(jobs).groupBy(jobs.type, jobs.status),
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
    db.select({
      total: sql<number>`count(*)::int`,
      withAudioVecs: sql<number>`count(*) filter (where ${albums.effnetVec} is not null and ${albums.clapVec} is not null)::int`,
      withAudioFeatures: sql<number>`count(*) filter (where ${albums.audioFeatures} is not null)::int`,
      withLabelOrYear: sql<number>`count(*) filter (where ${albums.originalReleaseYear} is not null or ${albums.recordLabel} is not null)::int`,
      withMetadataVec: sql<number>`count(*) filter (where ${albums.metadataVec} is not null)::int`,
    }).from(albums).where(eq(albums.hidden, false)),
    db.select({
      total: sql<number>`count(*)::int`,
      withStoredPreview: sql<number>`count(*) filter (where ${tracks.previewUrl} like '/api/previews/%')::int`,
      albumsWithStoredPreviews: sql<number>`count(distinct ${tracks.albumId}) filter (where ${tracks.previewUrl} like '/api/previews/%')::int`,
      withAudioVecs: sql<number>`count(*) filter (where ${tracks.effnetVec} is not null and ${tracks.clapVec} is not null)::int`,
      withAudioFeatures: sql<number>`count(*) filter (where ${tracks.audioFeatures} is not null)::int`,
    }).from(tracks).innerJoin(albums, eq(tracks.albumId, albums.id)).where(eq(albums.hidden, false)),
    db.select({
      key: appSettings.key,
      value: appSettings.value,
      updatedAt: appSettings.updatedAt,
    }).from(appSettings).where(like(appSettings.key, "backfill:%")),
    getPlaybackOverview(),
    db.select({ value: appSettings.value }).from(appSettings).where(eq(appSettings.key, livePlaybackKey)),
  ]);

  const trackedByAlbum = new Map<string, TrackedTrack[]>();
  for (const track of tracked) {
    const existing = trackedByAlbum.get(track.albumId);
    if (existing) existing.push(track);
    else trackedByAlbum.set(track.albumId, [track]);
  }
  const catalogSlotsByAlbum = new Map<string, CatalogTrackSlot[]>();
  const catalogTracksByAlbum = new Map<string, Array<{
    id: string;
    title: string;
    position: string | null;
    discNumber: number;
    trackNumber: number;
    durationMs: number | null;
    spotifyId: string | null;
    previewUrl: string | null;
  }>>();
  for (const t of inProgressAlbumTracks) {
    const slot: CatalogTrackSlot = {
      id: t.id,
      spotifyId: t.spotifyId,
      discNumber: t.discNumber,
      trackNumber: t.trackNumber,
    };
    const list = catalogSlotsByAlbum.get(t.albumId);
    if (list) list.push(slot);
    else catalogSlotsByAlbum.set(t.albumId, [slot]);

    const detailList = catalogTracksByAlbum.get(t.albumId);
    const entry = {
      id: t.id,
      title: t.title,
      position: t.position,
      discNumber: t.discNumber,
      trackNumber: t.trackNumber,
      durationMs: t.durationMs,
      spotifyId: t.spotifyId,
      previewUrl: t.previewUrl,
    };
    if (detailList) detailList.push(entry);
    else catalogTracksByAlbum.set(t.albumId, [entry]);
  }
  const albumCount = (status: typeof albums.$inferSelect.status) =>
    statusCounts.find((row) => row.status === status)?.count ?? 0;
  const pendingJobs = jobGroups.find((row) => row.status === "pending");
  const runningJobs = jobGroups.find((row) => row.status === "running");
  const failedJobs = jobGroups.find((row) => row.status === "failed");
  const completedJobs = jobGroups.find((row) => row.status === "completed");
  const lastArtworkCheck = completedJobs?.lastArtworkCheck;
  const emptyCounts = (): JobTypeCounts => ({ pending: 0, running: 0, failed: 0, completed: 0 });
  const jobsByType: Record<typeof jobs.$inferSelect.type, JobTypeCounts> = {
    embed_audio: emptyCounts(),
    enrich_album: emptyCounts(),
    recompute_metadata_vec: emptyCounts(),
    check_artist_artwork: emptyCounts(),
  };
  for (const row of jobTypeGroups) {
    jobsByType[row.type][row.status] = row.count;
  }
  const backfills = parseBackfillStatuses(backfillRows);
  const rawLive = livePlayback?.value && typeof livePlayback.value === "object"
    ? (livePlayback.value as Record<string, unknown>) : null;
  const liveAlbumId = typeof rawLive?.albumId === "string" && isRecordId(rawLive.albumId) ? rawLive.albumId : null;
  const [liveAlbumRow] = liveAlbumId
    ? await db.select({ status: albums.status, coverPath: albums.coverPath }).from(albums).where(eq(albums.id, liveAlbumId))
    : [];
  const nowPlaying = rawLive && rawLive.isPlaying === true && rawLive.itemType === "track"
    ? {
      isPlaying: true,
      isAlbumListening: rawLive.isAlbumListening === true,
      overridden: rawLive.overridden === true,
      albumId: liveAlbumId,
      albumStatus: liveAlbumRow?.status ?? null,
      spotifyAlbumId: typeof rawLive.spotifyAlbumId === "string" ? rawLive.spotifyAlbumId : null,
      albumType: typeof rawLive.albumType === "string" ? rawLive.albumType : null,
      albumTitle: typeof rawLive.albumTitle === "string" ? rawLive.albumTitle : null,
      artistName: typeof rawLive.artistName === "string" ? rawLive.artistName : null,
      trackTitle: typeof rawLive.trackTitle === "string" ? rawLive.trackTitle : null,
      coverPath: liveAlbumRow?.coverPath ?? null,
      coverUrl: typeof rawLive.coverUrl === "string" ? rawLive.coverUrl : null,
      contextType: typeof rawLive.contextType === "string" ? rawLive.contextType : null,
      shuffleState: rawLive.shuffleState === true,
      positionMs: typeof rawLive.positionMs === "number" ? rawLive.positionMs : null,
      durationMs: typeof rawLive.durationMs === "number" ? rawLive.durationMs : null,
      lastPolledAt: typeof rawLive.lastPolledAt === "string" ? rawLive.lastPolledAt : null,
    }
    : null;
  const withTrackCount = (row: typeof albumRows[number]) => ({
    ...row,
    totalTracks: Math.max(row.totalTracks ?? 0, row.tracklistCount),
  });

  return {
    inProgress: albumRows.filter((row) => row.status === "in_progress").map((row) => {
      const albumTracked = trackedByAlbum.get(row.id) ?? [];
      const completedKeys = new Set(
        albumTracked
          .filter((entry) => entry.completed)
          .map((entry) => splitProgressTrackId(entry.trackSpotifyId).spotifyId)
          .filter((key): key is string => Boolean(key)),
      );
      const albumTracks = (catalogTracksByAlbum.get(row.id) ?? []).map((track) => ({
        id: track.id,
        title: track.title,
        position: track.position,
        discNumber: track.discNumber,
        trackNumber: track.trackNumber,
        durationMs: track.durationMs,
        previewUrl: track.previewUrl,
        completed: Boolean(
          (track.spotifyId && completedKeys.has(track.spotifyId)) || completedKeys.has(`track:${track.id}`),
        ),
      }));
      return {
        ...row,
        tracks: albumTracks,
        ...albumProgress(
          albumTracked,
          withTrackCount(row).totalTracks,
          catalogSlotsByAlbum.get(row.id),
          activeProgressEdition(livePlayback?.value, row.id),
        ),
      };
    }),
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
    jobsByType,
    backfills,
    nowPlaying,
    coverage: {
      albums: {
        total: albumCoverageRow?.total ?? 0,
        withStoredPreviews: trackCoverageRow?.albumsWithStoredPreviews ?? 0,
        withAudioVecs: albumCoverageRow?.withAudioVecs ?? 0,
        withAudioFeatures: albumCoverageRow?.withAudioFeatures ?? 0,
        withLabelOrYear: albumCoverageRow?.withLabelOrYear ?? 0,
        withMetadataVec: albumCoverageRow?.withMetadataVec ?? 0,
      },
      tracks: {
        total: trackCoverageRow?.total ?? 0,
        withStoredPreview: trackCoverageRow?.withStoredPreview ?? 0,
        withAudioVecs: trackCoverageRow?.withAudioVecs ?? 0,
        withAudioFeatures: trackCoverageRow?.withAudioFeatures ?? 0,
      },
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
