import { and, eq, inArray, sql } from "drizzle-orm";

import type { getDatabase } from "@/db";
import { albumArtists, albums, appSettings, artists, inProgressTracks, jobs, listenEvents, playbackState, tracks } from "@/db/schema";
import type { PendingReviewNotice } from "@/lib/discord";
import { albumCredits } from "@/lib/enrichment/catalog";
import { isProviderFieldLocked } from "@/lib/field-locks";
import { updateAlbumMetadataVector } from "@/lib/metadata-vec";
import { claimSlug } from "@/lib/slug";
import { SpotifyError, type SpotifyAlbumSummary, type SpotifyClient, type SpotifyPlayback } from "@/lib/spotify";

type Database = ReturnType<typeof getDatabase>["db"];
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
type Notifier = (notice: PendingReviewNotice) => Promise<void>;

const livePlaybackKey = "live_playback";
const spotifyLibrarySyncKey = "spotify_library_sync";
export const ignoredLibrarySpotifyIdsKey = "ignored_library_spotify_ids";
const spotifyLibrarySyncIntervalMs = 24 * 60 * 60_000;

function normalizeExactText(value: string) {
  return stripNul(value)
    .normalize("NFKC")
    .replace(/\p{Cf}/gu, "")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2013\u2014]/g, "-")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

export function exactAlbumReleaseKey(title: string, primaryArtist: string) {
  const normTitle = normalizeExactText(title);
  const normArtist = normalizeExactText(primaryArtist);
  return normTitle && normArtist ? `${normArtist}\0${normTitle}` : null;
}
const trackingAlbumFields = {
  id: albums.id,
  title: albums.title,
  status: albums.status,
  totalTracks: albums.totalTracks,
  lockedFields: albums.lockedFields,
  lastListenedAt: albums.lastListenedAt,
};

type TrackingAlbum = {
  [Field in keyof typeof trackingAlbumFields]: typeof albums.$inferSelect[Field];
};

type PlaybackCursor = {
  albumId: string | null;
  spotifyAlbumId: string;
  albumUri: string;
  trackSpotifyId: string;
  discNumber: number;
  trackNumber: number;
  positionMs: number;
  durationMs: number;
  totalTracks: number;
  isPlaying: boolean;
  counted: boolean;
  polledAt: number;
};

function stripNul(value: string): string;
function stripNul(value: string | null | undefined): string | null;
function stripNul(value: string | null | undefined) {
  return value?.replaceAll("\0", "") ?? null;
}

async function findAlbum(tx: Transaction, spotifyId: string) {
  const [album] = await tx.select(trackingAlbumFields).from(albums)
    .where(eq(albums.spotifyId, spotifyId)).for("update");
  return album;
}

export async function importSpotifyAlbum(tx: Transaction, source: SpotifyAlbumSummary) {
  const spotifyId = stripNul(source.id);
  const title = stripNul(source.name);
  const releaseDate = stripNul(source.release_date);
  const { album, inserted } = await claimSlug(title, "album", async (slug) => {
    const [album] = await tx.insert(albums).values({
      title,
      slug,
      spotifyId,
      status: "listen_to",
      releaseType: source.album_type,
      releaseDate,
      releaseYear: releaseDate ? Number(releaseDate.slice(0, 4)) || null : null,
      totalTracks: source.total_tracks,
      coverUrl: stripNul(source.images[0]?.url),
      spotifyUrl: stripNul(source.external_urls?.spotify),
    }).onConflictDoNothing().returning(trackingAlbumFields);
    if (album) return { album, inserted: true };
    const existing = await findAlbum(tx, spotifyId);
    if (existing) return { album: existing, inserted: false };
  });

  if (inserted) {
    for (const [position, sourceArtist] of source.artists.entries()) {
      const spotifyId = stripNul(sourceArtist.id);
      if (!spotifyId) continue;
      const name = stripNul(sourceArtist.name);
      const { id: artistId } = await claimSlug(name, "artist", async (slug) => {
        const [existing] = await tx.select({ id: artists.id }).from(artists).where(eq(artists.spotifyId, spotifyId));
        if (existing) return existing;
        const [artist] = await tx.insert(artists).values({
          slug, name, spotifyId,
        }).onConflictDoNothing().returning({ id: artists.id });
        return artist;
      });
      await tx.insert(albumArtists).values({ albumId: album.id, artistId, position }).onConflictDoNothing();
    }
  }
  return { album, inserted };
}

export async function queueListeningJobs(tx: Transaction, albumId: string, startListening: boolean) {
  // The caller has inserted or locked the album row, serializing with Admin refresh.
  const types = startListening ? (["embed_audio", "enrich_album"] as const) : (["enrich_album"] as const);
  const active = await tx.select({ type: jobs.type }).from(jobs).where(and(
    inArray(jobs.type, types),
    inArray(jobs.status, ["pending", "running"]),
    sql`${jobs.payload}->>'albumId' = ${albumId}`,
  ));
  const missing = types.filter((type) => !active.some((job) => job.type === type));
  if (missing.length) await tx.insert(jobs).values(missing.map((type) => ({ type, payload: { albumId } })));
}

export function isTrackComplete(playedMs: number, durationMs: number) {
  return durationMs > 0 && playedMs >= Math.min(durationMs * 0.8, Math.max(durationMs - 30_000, durationMs * 0.5));
}

type TrackPosition = Pick<PlaybackCursor, "discNumber" | "trackNumber">;

function compareTracks(left: TrackPosition, right: TrackPosition) {
  return left.discNumber - right.discNumber || left.trackNumber - right.trackNumber;
}

function catalogTracks(tx: Transaction, albumId: string) {
  return tx.select({
    discNumber: tracks.discNumber, trackNumber: tracks.trackNumber,
    trackSpotifyId: tracks.spotifyId, durationMs: tracks.durationMs,
  }).from(tracks).where(eq(tracks.albumId, albumId)).orderBy(tracks.discNumber, tracks.trackNumber);
}

function completedCatalogTracks(catalog: Awaited<ReturnType<typeof catalogTracks>>, previous: PlaybackCursor) {
  return catalog.flatMap((track) => track.trackSpotifyId && track.durationMs ? [{
    ...previous, ...track, trackSpotifyId: track.trackSpotifyId, durationMs: track.durationMs, positionMs: track.durationMs,
  }] : []);
}

function restartedTrack(previous: PlaybackCursor, positionMs: number) {
  return positionMs <= 30_000 && previous.positionMs - positionMs > 1_000;
}

async function naturalTransition(tx: Transaction, previous: PlaybackCursor, current: PlaybackCursor) {
  const elapsed = current.polledAt - previous.polledAt;
  const order = compareTracks(previous, current);
  const wrapped = order >= 0;
  const sameTrackAlbumWrap = wrapped && order === 0 && previous.totalTracks > 1;
  const expected = previous.durationMs - previous.positionMs + current.positionMs;
  const tolerance = 3_000;
  if (!previous.isPlaying || !current.isPlaying || elapsed > 120_000 || expected > elapsed + tolerance) return null;
  if (sameTrackAlbumWrap && previous.trackSpotifyId !== current.trackSpotifyId) return null;

  const skippedBefore: PlaybackCursor[] = [];
  const skippedAfter: PlaybackCursor[] = [];
  if ((order !== 0 || sameTrackAlbumWrap) && previous.albumId) {
    const catalog = await catalogTracks(tx, previous.albumId);
    const from = catalog.findIndex((track) => compareTracks(track, previous) === 0);
    const to = catalog.findIndex((track) => compareTracks(track, current) === 0);
    if (catalog.length === previous.totalTracks && from >= 0 && to >= 0) {
      skippedBefore.push(...completedCatalogTracks(catalog.slice(from + 1, wrapped ? catalog.length : to), previous));
      if (wrapped) skippedAfter.push(...completedCatalogTracks(catalog.slice(0, to), previous));
      const skippedCount = wrapped ? catalog.length - from - 1 + to : to - from - 1;
      if (skippedBefore.length + skippedAfter.length !== skippedCount) return null;
    } else if (sameTrackAlbumWrap) return null;
  }

  const skippedDuration = [...skippedBefore, ...skippedAfter].reduce((sum, track) => sum + track.durationMs, 0);
  const albumDurationMs = previous.durationMs + skippedDuration;
  const timingError = elapsed - expected - skippedDuration;
  // A short release can loop again before the next poll. Credit one inferred traversal per poll.
  const extraTime = sameTrackAlbumWrap && timingError > tolerance
    ? Math.round(timingError / albumDurationMs) * albumDurationMs : 0;
  if (Math.abs(timingError - extraTime) > tolerance) return null;
  return { wrapped, skippedBefore, skippedAfter };
}

async function recordTrack(tx: Transaction, cursor: PlaybackCursor, album: TrackingAlbum, now: Date) {
  const { trackSpotifyId, positionMs, durationMs } = cursor;
  const completed = isTrackComplete(positionMs, durationMs);
  const [track] = await tx.insert(inProgressTracks).values({
    albumId: album.id, trackSpotifyId, durationMs, playedMs: positionMs, completed, updatedAt: now,
  }).onConflictDoUpdate({
    target: [inProgressTracks.albumId, inProgressTracks.trackSpotifyId],
    set: {
      playedMs: sql`greatest(${inProgressTracks.playedMs}, ${positionMs})`,
      completed: completed ? true : inProgressTracks.completed,
      durationMs,
      updatedAt: now,
    },
  }).returning({ completed: inProgressTracks.completed });

  if (!track.completed) return null;

  const tracksPlayed = await tx.$count(inProgressTracks, and(
    eq(inProgressTracks.albumId, album.id), eq(inProgressTracks.completed, true),
  ));
  const totalTracks = Math.max(album.totalTracks ?? 0, cursor.totalTracks, tracksPlayed);
  if (tracksPlayed * 10 < totalTracks * 9) return null;

  const needsReview = album.status === "listen_to" || album.status === "in_progress";
  const [updated] = await tx.update(albums).set({
    status: needsReview ? "pending_review" : album.status,
    listenCount: sql`${albums.listenCount} + 1`,
    firstListenedAt: sql`coalesce(${albums.firstListenedAt}, ${now.toISOString()}::timestamptz)`,
    lastListenedAt: now,
    updatedAt: now,
  }).where(eq(albums.id, album.id)).returning({ coverUrl: albums.coverUrl });

  await tx.insert(listenEvents).values({
    albumId: album.id, listenedAt: now, source: "spotify", tracksPlayed, totalTracks,
    completionRatio: tracksPlayed / totalTracks,
  });
  await tx.delete(inProgressTracks).where(eq(inProgressTracks.albumId, album.id));

  album.lastListenedAt = now;
  if (!needsReview) return { notice: null };

  album.status = "pending_review";
  const credits = await albumCredits(tx, album.id);
  return { notice: {
    albumId: album.id, title: album.title, coverUrl: updated.coverUrl,
    artistName: credits.map(({ name }) => name).join(", "),
  } };
}

type AlbumPlaybackTrack = Extract<NonNullable<SpotifyPlayback["item"]>, { type: "track" }>;

function playbackPosition(playback: SpotifyPlayback | null) {
  const progress = playback?.progress_ms;
  const duration = playback?.item?.duration_ms;
  return progress != null && duration != null && Number.isInteger(progress) && progress >= 0 && progress <= duration
    ? progress : null;
}

export function qualifiesForAlbumTracking(
  playback: SpotifyPlayback | null,
): playback is SpotifyPlayback & { item: AlbumPlaybackTrack & { id: string; album: SpotifyAlbumSummary } } {
  const item = playback?.item;
  return playback?.is_playing === true &&
    item?.type === "track" && !item.is_local && Boolean(stripNul(item.id)) && Boolean(stripNul(item.album?.id)) &&
    item.album.album_type === "album" && item.album.total_tracks != null && playback.shuffle_state === false &&
    playback.context?.type === "album" &&
    playback.context.uri === (item.album.uri ?? `spotify:album:${item.album.id}`) &&
    (playback.progress_ms == null || playbackPosition(playback) !== null);
}

async function completedAlbumTail(tx: Transaction, albumId: string, previous: PlaybackCursor, elapsed: number, positionMs: number) {
  let finish = previous.durationMs - previous.positionMs;
  if (elapsed < finish) return [];

  let trailing: Awaited<ReturnType<typeof catalogTracks>> = [];
  if (previous.trackNumber !== previous.totalTracks) {
    const catalog = await catalogTracks(tx, albumId);
    const index = catalog.findIndex((track) => compareTracks(track, previous) === 0);
    if (catalog.length !== previous.totalTracks || index < 0) return [];
    trailing = catalog.slice(index + 1);
    for (const track of trailing) {
      if (track.durationMs === null || track.durationMs <= 0) return [];
      finish += track.durationMs;
    }
  }
  if (elapsed < finish || Math.abs(elapsed - finish - positionMs) > 3_000) return [];
  return [{ ...previous, positionMs: previous.durationMs }, ...completedCatalogTracks(trailing, previous)];
}

function liveDetails(playback: SpotifyPlayback | null) {
  const item = playback?.item;
  const isTrack = item?.type === "track";
  return {
    isPlaying: Boolean(playback?.is_playing && item),
    isAlbumListening: qualifiesForAlbumTracking(playback),
    contextType: stripNul(playback?.context?.type),
    shuffleState: Boolean(playback?.shuffle_state),
    itemType: item?.type ?? null,
    trackSpotifyId: stripNul(item?.id),
    trackTitle: stripNul(item?.name),
    albumTitle: stripNul(isTrack ? item.album?.name : item?.show?.name),
    artistName: stripNul(isTrack ? item.artists.map((artist) => artist.name).join(", ") : item?.show?.publisher),
    coverUrl: stripNul(isTrack ? item.album?.images[0]?.url : item?.images[0]?.url),
    spotifyUrl: stripNul(item?.external_urls?.spotify),
    spotifyUri: stripNul(item?.uri),
    previewUrl: stripNul(isTrack ? item.preview_url : null),
    durationMs: item?.duration_ms ?? null,
    positionMs: playbackPosition(playback),
  };
}

export async function pollSpotifyPlayback(
  db: Database,
  spotify: Pick<SpotifyClient, "getCurrentlyPlaying">,
  notifier: Notifier,
) {
  const playback = await spotify.getCurrentlyPlaying();
  const polledAt = Date.now();
  const now = new Date(polledAt);
  const live = liveDetails(playback);
  const item = playback?.item;
  const track = qualifiesForAlbumTracking(playback) ? playback.item : null;
  const sourceAlbumId = stripNul(item?.type === "track" ? item.album?.id : null);

  const { notices, completedListens } = await db.transaction(async (tx) => {
    // Serialize playback writes even if multiple server workers poll at once.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('albumlog:spotify-playback'))`);
    const [stored] = await tx.select({ value: appSettings.value }).from(appSettings).where(eq(appSettings.key, livePlaybackKey));
    const snapshot = stored?.value as { lastPolledAt: string; cursor: PlaybackCursor | null; isAlbumListening?: boolean } | undefined;
    const notices: PendingReviewNotice[] = [];
    let completedListens = 0;
    if (snapshot && Date.parse(snapshot.lastPolledAt) >= polledAt) return { notices, completedListens };

    async function record(sample: PlaybackCursor, album: TrackingAlbum) {
      const result = await recordTrack(tx, sample, album, now);
      if (!result) return false;
      completedListens++;
      if (result.notice) notices.push(result.notice);
      return true;
    }

    // Earlier snapshots could contain a cursor from casual playback.
    const previous = snapshot?.isAlbumListening !== undefined ? snapshot.cursor : null;

    async function recordPrevious(samples: PlaybackCursor[]) {
      if (!samples.length || !previous?.albumId) return false;
      const album = await findAlbum(tx, previous.spotifyAlbumId);
      if (album?.id !== previous.albumId) return false;
      if ((album.lastListenedAt?.getTime() ?? 0) >= previous.polledAt) return true;
      for (const sample of samples) {
        if (await record(sample, album)) return true;
      }
      return false;
    }

    let cursor: PlaybackCursor | null = null;
    let albumId: string | null = null;

    if (track) {
      const trackSpotifyId = stripNul(track.linked_from?.id) || stripNul(track.id);
      const spotifyAlbumId = stripNul(track.album.id);
      const sameAlbum = previous?.spotifyAlbumId === spotifyAlbumId;
      const sameTrack = sameAlbum && previous.trackSpotifyId === trackSpotifyId;
      const positionMs = Math.min(track.duration_ms, Math.max(0, live.positionMs ?? (sameTrack ? previous.positionMs : 0)));
      cursor = {
        albumId: null,
        spotifyAlbumId,
        albumUri: stripNul(track.album.uri ?? `spotify:album:${track.album.id}`),
        trackSpotifyId,
        discNumber: track.disc_number,
        trackNumber: track.track_number,
        positionMs,
        durationMs: track.duration_ms,
        totalTracks: track.album.total_tracks,
        isPlaying: live.isPlaying,
        counted: false,
        polledAt,
      };

      const order = previous ? compareTracks(previous, cursor) : 0;
      const elapsed = polledAt - (previous?.polledAt ?? polledAt);
      const transition = sameAlbum && previous?.albumId && (!sameTrack || elapsed >= previous.durationMs ||
        positionMs < previous.positionMs || elapsed > positionMs + 3_000)
        ? await naturalTransition(tx, previous, cursor)
        : null;
      const restarted = sameAlbum && (transition?.wrapped ||
        (positionMs <= 30_000 && order > 0) || (sameTrack && restartedTrack(previous, positionMs)));

      let previousCounted = previous?.counted ?? false;
      if (previous?.albumId && !previousCounted) {
        if (transition) {
          previousCounted = await recordPrevious([{ ...previous, positionMs: previous.durationMs }, ...transition.skippedBefore]);
        } else if (!sameAlbum && previous.isPlaying && live.positionMs !== null && elapsed <= 120_000) {
          const tail = await completedAlbumTail(tx, previous.albumId, previous, elapsed, live.positionMs);
          await recordPrevious(tail);
        }
      }

      let album = await findAlbum(tx, spotifyAlbumId);
      const continuingAlbumId = sameAlbum && !restarted && (sameTrack || previous.isPlaying)
        ? previous.albumId : null;
      // A deleted album stays out of the catalog while this playback continues.
      if (live.isPlaying && !album && !continuingAlbumId) album = (await importSpotifyAlbum(tx, track.album)).album;

      if (album && live.isPlaying) {
        if (album.status === "listen_to") {
          await tx.update(albums).set({ status: "in_progress", updatedAt: now }).where(eq(albums.id, album.id));
          await queueListeningJobs(tx, album.id, true);
          album.status = "in_progress";
        } else if ((!sameAlbum || !previous.albumId) && !isProviderFieldLocked(album.lockedFields, "tracks") &&
            !(await tx.$count(tracks, eq(tracks.albumId, album.id)))) {
          await queueListeningJobs(tx, album.id, false);
        }
      }

      albumId = album?.id ?? null;
      cursor.albumId = albumId ?? continuingAlbumId;
      // After recording at 90%, the remaining tracks in this pass belong to that listen.
      cursor.counted = Boolean(sameAlbum && !restarted && (previousCounted ||
        (album?.lastListenedAt && album.lastListenedAt.getTime() >= previous.polledAt)));
      if (album && live.isPlaying && !cursor.counted) {
        for (const missed of transition?.skippedAfter ?? []) {
          cursor.counted = await record(missed, album);
          if (cursor.counted) break;
        }
        if (!cursor.counted) cursor.counted = await record(cursor, album);
      }
    } else {
      if (sourceAlbumId) {
        const [album] = await tx.select({ id: albums.id }).from(albums).where(eq(albums.spotifyId, sourceAlbumId));
        albumId = album?.id ?? null;
      }

      const currentTrackId = stripNul(item?.type === "track" ? item.linked_from?.id : null) || live.trackSpotifyId;
      const sameTrack = sourceAlbumId === previous?.spotifyAlbumId && currentTrackId === previous?.trackSpotifyId;
      if (previous && (!item || sameTrack)) {
        const positionMs = (sameTrack ? live.positionMs : null) ?? previous.positionMs;
        // Keep the listen across pauses and mode changes, without inferring album playback across them.
        if (!restartedTrack(previous, positionMs)) cursor = { ...previous, positionMs, isPlaying: false };
      }

      const elapsed = polledAt - (previous?.polledAt ?? polledAt);
      const leftAlbumContext = (sourceAlbumId && sourceAlbumId !== previous?.spotifyAlbumId) || live.contextType !== "album" ||
        stripNul(playback?.context?.uri) !== previous?.albumUri;
      if (live.isPlaying && leftAlbumContext && previous?.isPlaying && previous.albumId && !previous.counted &&
          live.positionMs !== null && (!sameTrack || live.positionMs < previous.positionMs) && elapsed <= 120_000) {
        const tail = await completedAlbumTail(tx, previous.albumId, previous, elapsed, live.positionMs);
        if (tail.length) {
          cursor = null;
          await recordPrevious(tail);
        }
      }
    }

    const state = {
      albumId,
      trackSpotifyId: live.trackSpotifyId,
      positionMs: live.positionMs,
      durationMs: live.durationMs,
      isPlaying: live.isPlaying,
      lastPolledAt: now,
      updatedAt: now,
    };
    await tx.insert(playbackState).values(state).onConflictDoUpdate({ target: playbackState.singleton, set: state });
    const value = { ...live, albumId, lastPolledAt: now.toISOString(), cursor };
    await tx.insert(appSettings).values({ key: livePlaybackKey, value }).onConflictDoUpdate({
      target: appSettings.key, set: { value, updatedAt: now },
    });
    return { notices, completedListens };
  });

  for (const notice of notices) {
    try {
      await notifier(notice);
    } catch {
      console.error("Spotify listen notification failed");
    }
  }
  return { isPlaying: live.isPlaying, completedListens };
}

export async function syncSavedLibrary(db: Database, spotify: Pick<SpotifyClient, "getSavedAlbums">) {
  const [existingRows, ignoredSetting] = await Promise.all([
    db.select({ title: albums.title, artist: artists.name })
      .from(albums)
      .innerJoin(albumArtists, and(eq(albumArtists.albumId, albums.id), eq(albumArtists.position, 0)))
      .innerJoin(artists, eq(artists.id, albumArtists.artistId)),
    db.select({ value: appSettings.value }).from(appSettings).where(eq(appSettings.key, ignoredLibrarySpotifyIdsKey)),
  ]);
  const existingExactKeys = new Set<string>();
  for (const row of existingRows) {
    const key = exactAlbumReleaseKey(row.title, row.artist);
    if (key) existingExactKeys.add(key);
  }
  const ignoredSpotifyIds = new Set<string>(
    Array.isArray(ignoredSetting[0]?.value)
      ? ignoredSetting[0].value.filter((item): item is string => typeof item === "string")
      : [],
  );

  let imported = 0;
  let offset = 0;
  for (;;) {
    const page = await spotify.getSavedAlbums(50, offset);
    const nextOffset = page.offset + page.items.length;
    if (page.offset !== offset || (page.next && nextOffset <= offset)) {
      throw new SpotifyError("Spotify returned an invalid saved albums offset. Retry the sync.", 502);
    }
    for (const { album } of page.items) {
      const spotifyId = album ? stripNul(album.id) : "";
      if (!album || !spotifyId || ignoredSpotifyIds.has(spotifyId)) continue;
      const exactKey = exactAlbumReleaseKey(album.name, album.artists[0]?.name ?? "");
      if (exactKey && existingExactKeys.has(exactKey)) continue;
      const inserted = await db.transaction(async (tx) => {
        const existing = await findAlbum(tx, spotifyId);
        if (existing) return 0;
        const result = await importSpotifyAlbum(tx, album);
        if (!result.inserted) return 0;
        await updateAlbumMetadataVector(tx, result.album.id);
        await queueListeningJobs(tx, result.album.id, false);
        return 1;
      });
      if (inserted) {
        imported += inserted;
        if (exactKey) existingExactKeys.add(exactKey);
      }
    }
    if (!page.next) return { imported };
    offset = nextOffset;
  }
}

export function runDailySpotifyLibrarySync(db: Database, spotify: Pick<SpotifyClient, "getSavedAlbums">) {
  return db.transaction(async (tx) => {
    const lock = await tx.execute<{ acquired: boolean }>(
      sql`select pg_try_advisory_xact_lock(hashtext('albumlog:spotify-library-sync')) as acquired`,
    );
    if (!lock.rows[0]?.acquired) return;

    const [last] = await tx.select({ value: appSettings.value }).from(appSettings)
      .where(eq(appSettings.key, spotifyLibrarySyncKey));
    if (typeof last?.value === "number" && Date.now() - last.value < spotifyLibrarySyncIntervalMs) return;

    return syncAndRecordSpotifyLibrary(db, tx, spotify);
  });
}

export function runManualSpotifyLibrarySync(db: Database, spotify: Pick<SpotifyClient, "getSavedAlbums">) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('albumlog:spotify-library-sync'))`);
    return syncAndRecordSpotifyLibrary(db, tx, spotify);
  });
}

async function syncAndRecordSpotifyLibrary(
  db: Database, tx: Transaction, spotify: Pick<SpotifyClient, "getSavedAlbums">,
) {
  // Commit each album independently so its enrichment can start during the scan.
  const result = await syncSavedLibrary(db, spotify);
  const value = Date.now();
  await tx.insert(appSettings).values({ key: spotifyLibrarySyncKey, value }).onConflictDoUpdate({
    target: appSettings.key, set: { value, updatedAt: new Date(value) },
  });
  return result;
}
