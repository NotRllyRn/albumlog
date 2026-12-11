import { and, eq, inArray, like, notLike, sql } from "drizzle-orm";

import type { getDatabase } from "@/db";
import { albumArtists, albums, appSettings, artists, inProgressTracks, jobs, listenEvents, playbackState, tracks } from "@/db/schema";
import { compatibleReleaseGroupCredits, conflictingEditionMetadata, normalizeBaseAlbumTitle, normalizeExactTitle, sameAlbumCredits,
  spotifyAlbumCredits, spotifyReleaseYear, type ArtistIdentity } from "@/lib/album-identity";
import type { PendingReviewNotice } from "@/lib/discord";
import { albumCredits, primaryCredits, readCatalogCredits } from "@/lib/enrichment/catalog";
import { isProviderFieldLocked } from "@/lib/field-locks";
import { updateAlbumMetadataVector } from "@/lib/metadata-vec";
import { claimSlug } from "@/lib/slug";
import { isSpotifyError, SpotifyError, type SpotifyAlbumSummary, type SpotifyClient, type SpotifyPlayback } from "@/lib/spotify";
import { getIgnoredLibrarySpotifyIds, getMergedSpotifyAlbumAliases, lockSpotifyCatalog, type MergedSpotifyAlbumAlias } from "@/lib/spotify-catalog";
import { aliasedTrackPattern, aliasedTrackPrefix, livePlaybackKey } from "@/lib/spotify-progress";

type Database = ReturnType<typeof getDatabase>["db"];
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
type Notifier = (notice: PendingReviewNotice) => Promise<void>;

const spotifyLibrarySyncKey = "spotify_library_sync";
const spotifyLibrarySyncIntervalMs = 24 * 60 * 60_000;

const trackingAlbumFields = {
  id: albums.id,
  title: albums.title,
  status: albums.status,
  spotifyId: albums.spotifyId,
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
  sourceAlbumTitle?: string;
  trackSpotifyId: string;
  discNumber: number;
  trackNumber: number;
  positionMs: number;
  durationMs: number;
  totalTracks: number;
  isPlaying: boolean;
  counted: boolean;
  aliased?: boolean;
  polledAt: number;
};

type PlaybackSnapshot = { lastPolledAt: string; cursor: PlaybackCursor | null; isAlbumListening?: boolean };
type PollSpotify = Pick<SpotifyClient, "getCurrentlyPlaying"> & Partial<Pick<SpotifyClient, "getAlbum">>;

function stripNul(value: string): string;
function stripNul(value: string | null | undefined): string | null;
function stripNul(value: string | null | undefined) {
  return value?.replaceAll("\0", "") ?? null;
}

async function findAlbum(tx: Transaction, spotifyId: string, alias?: MergedSpotifyAlbumAlias, live?: { title?: string; credits: ArtistIdentity[] }) {
  const [album] = await tx.select(trackingAlbumFields).from(albums)
    .where(eq(albums.spotifyId, spotifyId)).for("update");
  if (album || !alias) return album;

  const [keeper] = await tx.select(trackingAlbumFields).from(albums).where(eq(albums.id, alias.albumId)).for("update");
  if (!keeper) return undefined;
  const baseTitle = normalizeBaseAlbumTitle(keeper.title);
  const sourceBaseTitle = normalizeBaseAlbumTitle(alias.edition?.baseTitle ?? alias.edition?.title ?? live?.title ?? "");
  if (!baseTitle || (baseTitle !== sourceBaseTitle && baseTitle !== normalizeBaseAlbumTitle(alias.keeperBaseTitle ?? ""))) return undefined;
  const credits = await readCatalogCredits(tx, keeper.id);
  const primary = primaryCredits(credits.get(keeper.id) ?? []);
  if (!compatibleReleaseGroupCredits(alias.edition?.primaryCredits ?? [], primary) ||
      !compatibleReleaseGroupCredits(live?.credits ?? [], primary)) return undefined;
  return keeper;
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
      releaseYear: spotifyReleaseYear(releaseDate),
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

export async function queueListeningJobs(tx: Transaction, albumId: string, queueAudio: boolean) {
  // The caller has inserted or locked the album row, serializing with Admin refresh.
  let needsAudio = queueAudio;
  if (needsAudio) {
    const [album] = await tx.select({
      hasAudio: sql<boolean>`${albums.effnetVec} is not null and ${albums.clapVec} is not null`,
    }).from(albums).where(eq(albums.id, albumId));
    if (album?.hasAudio) needsAudio = false;
  }
  const types = needsAudio ? (["embed_audio", "enrich_album"] as const) : (["enrich_album"] as const);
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

type TracklistEntry = Awaited<ReturnType<typeof catalogTracks>>[number];
type ReadPlaybackTracks = (cursor: PlaybackCursor) => Promise<TracklistEntry[]>;

function completedCatalogTracks(catalog: TracklistEntry[], previous: PlaybackCursor) {
  return catalog.flatMap((track) => track.trackSpotifyId && track.durationMs ? [{
    ...previous, ...track, trackSpotifyId: track.trackSpotifyId, durationMs: track.durationMs, positionMs: track.durationMs,
  }] : []);
}

function isNextTrack(previous: TrackPosition, current: TrackPosition) {
  return previous.discNumber === current.discNumber && current.trackNumber === previous.trackNumber + 1;
}

function matchesObservedTrack(entry: TracklistEntry, cursor: PlaybackCursor) {
  return entry.trackSpotifyId === cursor.trackSpotifyId && entry.durationMs === cursor.durationMs;
}

function restartedTrack(previous: PlaybackCursor, positionMs: number) {
  return positionMs <= 30_000 && previous.positionMs - positionMs > 1_000;
}

async function naturalTransition(readTracks: ReadPlaybackTracks, previous: PlaybackCursor, current: PlaybackCursor) {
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
    const catalog = previous.aliased && isNextTrack(previous, current) ? [] : await readTracks(previous);
    const from = catalog.findIndex((track) => compareTracks(track, previous) === 0);
    const to = catalog.findIndex((track) => compareTracks(track, current) === 0);
    if (catalog.length === previous.totalTracks && from >= 0 && to >= 0 &&
        (!previous.aliased || (matchesObservedTrack(catalog[from], previous) && matchesObservedTrack(catalog[to], current)))) {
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
  // Separate partial spins of each merged Spotify edition while crediting the keeper.
  const aliasPrefix = cursor.aliased ? aliasedTrackPrefix(cursor.spotifyAlbumId) : "";
  const progress = and(eq(inProgressTracks.albumId, album.id), aliasPrefix
    ? like(inProgressTracks.trackSpotifyId, `${aliasPrefix}%`) : notLike(inProgressTracks.trackSpotifyId, aliasedTrackPattern));
  const completed = isTrackComplete(positionMs, durationMs);
  const editionTotalTracks = cursor.totalTracks > 0 ? cursor.totalTracks : null;
  const [track] = await tx.insert(inProgressTracks).values({
    albumId: album.id, trackSpotifyId: aliasPrefix + trackSpotifyId, durationMs, editionTotalTracks,
    playedMs: positionMs, completed, updatedAt: now,
  }).onConflictDoUpdate({
    target: [inProgressTracks.albumId, inProgressTracks.trackSpotifyId],
    set: {
      playedMs: sql`greatest(${inProgressTracks.playedMs}, ${positionMs})`,
      completed: completed ? true : inProgressTracks.completed,
      durationMs,
      editionTotalTracks: sql`coalesce(${editionTotalTracks}, ${inProgressTracks.editionTotalTracks})`,
      updatedAt: now,
    },
  }).returning({ completed: inProgressTracks.completed });

  if (!track.completed) return null;

  const completedTracks = await tx.$count(inProgressTracks, and(progress, eq(inProgressTracks.completed, true)));
  const totalTracks = Math.max(cursor.aliased ? 0 : album.totalTracks ?? 0, cursor.totalTracks) || completedTracks;
  const tracksPlayed = Math.min(completedTracks, totalTracks);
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
  await tx.delete(inProgressTracks).where(progress);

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

export const trackingOverrideKey = "spotify_tracking_override";
const trackingOverrideTtlMs = 6 * 3_600_000;

export function qualifiesForAlbumTracking(
  playback: SpotifyPlayback | null,
  overrideSpotifyAlbumId?: string | null,
): playback is SpotifyPlayback & { item: AlbumPlaybackTrack & { id: string; album: SpotifyAlbumSummary } } {
  const item = playback?.item;
  if (
    playback?.is_playing !== true ||
    item?.type !== "track" || item.is_local ||
    !stripNul(item.id) || !stripNul(item.album?.id) ||
    item.album.total_tracks == null ||
    (playback.progress_ms != null && playbackPosition(playback) === null)
  ) {
    return false;
  }
  if (overrideSpotifyAlbumId && stripNul(item.album.id) === overrideSpotifyAlbumId) {
    return true;
  }
  return (item.album.album_type === "album" || item.album.album_type === "compilation") &&
    playback.shuffle_state === false &&
    playback.context?.type === "album" &&
    playback.context.uri === (item.album.uri ?? `spotify:album:${item.album.id}`);
}

async function completedAlbumTail(readTracks: ReadPlaybackTracks, previous: PlaybackCursor, elapsed: number, positionMs: number) {
  let finish = previous.durationMs - previous.positionMs;
  if (elapsed < finish) return [];

  let trailing: TracklistEntry[] = [];
  if (previous.trackNumber !== previous.totalTracks) {
    const catalog = await readTracks(previous);
    const index = catalog.findIndex((track) => compareTracks(track, previous) === 0);
    if (catalog.length !== previous.totalTracks || index < 0 || (previous.aliased && !matchesObservedTrack(catalog[index], previous))) return [];
    trailing = catalog.slice(index + 1);
    for (const track of trailing) {
      if (track.durationMs === null || track.durationMs <= 0) return [];
      finish += track.durationMs;
    }
  }
  if (elapsed < finish || Math.abs(elapsed - finish - positionMs) > 3_000) return [];
  return [{ ...previous, positionMs: previous.durationMs }, ...completedCatalogTracks(trailing, previous)];
}

function liveDetails(playback: SpotifyPlayback | null, overrideSpotifyAlbumId?: string | null) {
  const rawItem = playback?.item;
  const suppressed = Boolean(playback?.device?.is_private_session) || (rawItem?.type === "track" && Boolean(rawItem.is_local));
  const item = suppressed ? null : rawItem;
  const isTrack = item?.type === "track";
  const spotifyAlbumId = stripNul(isTrack ? item.album?.id : null);
  const overridden = Boolean(!suppressed && overrideSpotifyAlbumId && spotifyAlbumId === overrideSpotifyAlbumId);
  return {
    isPlaying: Boolean(playback?.is_playing && item),
    isAlbumListening: suppressed ? false : qualifiesForAlbumTracking(playback, overrideSpotifyAlbumId),
    overridden,
    spotifyAlbumId,
    albumType: isTrack ? (item.album?.album_type ?? null) : null,
    contextType: stripNul(playback?.context?.type),
    shuffleState: Boolean(playback?.shuffle_state),
    itemType: item?.type ?? null,
    trackSpotifyId: stripNul(item?.id),
    linkedTrackSpotifyId: stripNul(isTrack ? item.linked_from?.id : null),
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

async function preloadAlternateTracks(
  db: Database, spotify: PollSpotify, track: AlbumPlaybackTrack | null, live: ReturnType<typeof liveDetails>, polledAt: number,
) {
  if (!spotify.getAlbum || !live.isPlaying) return;
  const [stored] = await db.select({ value: appSettings.value }).from(appSettings).where(eq(appSettings.key, livePlaybackKey));
  const previous = (stored?.value as PlaybackSnapshot | undefined)?.cursor;
  if (!previous?.aliased || !previous.albumId || !previous.isPlaying) return;
  const elapsed = polledAt - previous.polledAt;
  if (elapsed <= 0 || elapsed > 120_000) return;

  if (track?.album?.id === previous.spotifyAlbumId) {
    const current = { discNumber: track.disc_number, trackNumber: track.track_number };
    const id = stripNul(track.linked_from?.id) || stripNul(track.id);
    if (isNextTrack(previous, current)) return;
    if (compareTracks(previous, current) === 0 && (previous.totalTracks <= 1 || id !== previous.trackSpotifyId ||
        elapsed + 3_000 < previous.durationMs - previous.positionMs + (live.positionMs ?? previous.positionMs))) return;
  } else if (previous.counted || previous.trackNumber === previous.totalTracks || live.positionMs === null ||
      elapsed < previous.durationMs - previous.positionMs) return;

  // Read the actual Spotify edition before taking playback or catalog locks.
  try {
    const album = await spotify.getAlbum(previous.spotifyAlbumId);
    if (album.id !== previous.spotifyAlbumId || album.total_tracks !== previous.totalTracks || album.tracks.length !== previous.totalTracks) return;
    const tracks = album.tracks.map((track): TracklistEntry => ({
      discNumber: track.disc_number, trackNumber: track.track_number,
      trackSpotifyId: stripNul(track.linked_from?.id) || stripNul(track.id), durationMs: track.duration_ms,
    })).sort(compareTracks);
    if (tracks.some((track, index) => !track.trackSpotifyId || !(track.durationMs && track.durationMs > 0) ||
        (index > 0 && compareTracks(tracks[index - 1], track) === 0))) return;
    return { spotifyAlbumId: album.id, tracks };
  } catch (error) {
    if (!isSpotifyError(error)) throw error;
  }
}

async function readActiveTrackingOverride(db: Database | Transaction, nowMs: number): Promise<string | null> {
  const [row] = await db.select({ value: appSettings.value }).from(appSettings).where(eq(appSettings.key, trackingOverrideKey));
  const value = row?.value as { spotifyAlbumId?: unknown; expiresAt?: unknown } | undefined;
  if (!value || typeof value.spotifyAlbumId !== "string" || !value.spotifyAlbumId) return null;
  if (typeof value.expiresAt === "string" && Date.parse(value.expiresAt) <= nowMs) return null;
  return value.spotifyAlbumId;
}

export async function pollSpotifyPlayback(
  db: Database,
  spotify: PollSpotify,
  notifier: Notifier,
) {
  const playback = await spotify.getCurrentlyPlaying();
  const polledAt = Date.now();
  const now = new Date(polledAt);
  const overrideSpotifyAlbumId = await readActiveTrackingOverride(db, polledAt);
  const live = liveDetails(playback, overrideSpotifyAlbumId);
  const item = playback?.item;
  const track = qualifiesForAlbumTracking(playback, overrideSpotifyAlbumId) ? playback.item : null;
  const sourceAlbumId = stripNul(item?.type === "track" ? item.album?.id : null);
  const alternate = await preloadAlternateTracks(db, spotify, track, live, polledAt);

  const { notices, completedListens } = await db.transaction(async (tx) => {
    // Serialize playback writes even if multiple server workers poll at once.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('albumlog:spotify-playback'))`);
    const [stored] = await tx.select({ value: appSettings.value }).from(appSettings).where(eq(appSettings.key, livePlaybackKey));
    const snapshot = stored?.value as PlaybackSnapshot | undefined;
    const notices: PendingReviewNotice[] = [];
    let completedListens = 0;
    if (snapshot && Date.parse(snapshot.lastPolledAt) >= polledAt) return { notices, completedListens };
    await lockSpotifyCatalog(tx);
    const aliases = await getMergedSpotifyAlbumAliases(tx);
    // Earlier snapshots could contain a cursor from casual playback.
    const previous = snapshot?.isAlbumListening !== undefined ? snapshot.cursor : null;
    const findPlaybackAlbum = (id: string) => {
      const current = id === sourceAlbumId && item?.type === "track" ? item.album : null;
      const title = current?.name ?? (id === previous?.spotifyAlbumId ? previous.sourceAlbumTitle : undefined);
      return findAlbum(tx, id, aliases.get(id), { title, credits: spotifyAlbumCredits(current?.artists ?? []) });
    };
    const readTracks: ReadPlaybackTracks = async (cursor) => {
      if (cursor.aliased) return alternate?.spotifyAlbumId === cursor.spotifyAlbumId ? alternate.tracks : [];
      return cursor.albumId ? catalogTracks(tx, cursor.albumId) : [];
    };

    async function record(sample: PlaybackCursor, album: TrackingAlbum) {
      const result = await recordTrack(tx, sample, album, now);
      if (!result) return false;
      completedListens++;
      if (result.notice) notices.push(result.notice);
      return true;
    }

    async function recordPrevious(samples: PlaybackCursor[]) {
      if (!samples.length || !previous?.albumId) return false;
      const album = await findPlaybackAlbum(previous.spotifyAlbumId);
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
      let album = await findPlaybackAlbum(spotifyAlbumId);
      const sameAlbum = previous?.spotifyAlbumId === spotifyAlbumId;
      const sameTrack = sameAlbum && previous.trackSpotifyId === trackSpotifyId;
      const positionMs = Math.min(track.duration_ms, Math.max(0, live.positionMs ?? (sameTrack ? previous.positionMs : 0)));
      cursor = {
        albumId: null,
        spotifyAlbumId,
        albumUri: stripNul(track.album.uri ?? `spotify:album:${track.album.id}`),
        sourceAlbumTitle: stripNul(track.album.name),
        trackSpotifyId,
        discNumber: track.disc_number,
        trackNumber: track.track_number,
        positionMs,
        durationMs: track.duration_ms,
        totalTracks: track.album.total_tracks,
        isPlaying: live.isPlaying,
        counted: false,
        aliased: Boolean(album && album.spotifyId !== spotifyAlbumId),
        polledAt,
      };

      const order = previous ? compareTracks(previous, cursor) : 0;
      const elapsed = polledAt - (previous?.polledAt ?? polledAt);
      const transition = sameAlbum && previous?.albumId && (!sameTrack || elapsed >= previous.durationMs ||
        positionMs < previous.positionMs || elapsed > positionMs + 3_000)
        ? await naturalTransition(readTracks, previous, cursor)
        : null;
      const restarted = sameAlbum && (transition?.wrapped ||
        (positionMs <= 30_000 && order > 0) || (sameTrack && restartedTrack(previous, positionMs)));

      let previousCounted = previous?.counted ?? false;
      if (previous?.albumId && !previousCounted) {
        if (transition) {
          previousCounted = await recordPrevious([{ ...previous, positionMs: previous.durationMs }, ...transition.skippedBefore]);
        } else if (!sameAlbum && previous.isPlaying && live.positionMs !== null && elapsed <= 120_000) {
          const tail = await completedAlbumTail(readTracks, previous, elapsed, live.positionMs);
          await recordPrevious(tail);
        }
      }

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
        for (const missed of previous?.albumId === album.id ? transition?.skippedAfter ?? [] : []) {
          cursor.counted = await record(missed, album);
          if (cursor.counted) break;
        }
        if (!cursor.counted) cursor.counted = await record(cursor, album);
      }
    } else {
      if (sourceAlbumId) {
        const album = await findPlaybackAlbum(sourceAlbumId);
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
        const tail = await completedAlbumTail(readTracks, previous, elapsed, live.positionMs);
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
    if (completedListens > 0 && overrideSpotifyAlbumId && sourceAlbumId === overrideSpotifyAlbumId) {
      await tx.delete(appSettings).where(eq(appSettings.key, trackingOverrideKey));
    }
    return { notices, completedListens };
  });

  for (const notice of notices) {
    try {
      await notifier(notice);
    } catch {
      console.error("Spotify listen notification failed");
    }
  }
  const remainingMs = live.isPlaying && live.durationMs != null && live.positionMs != null
    ? Math.max(0, live.durationMs - live.positionMs) : null;
  return { isPlaying: live.isPlaying, completedListens, remainingMs };
}

export async function overrideStartTracking(
  db: Database,
  spotify: PollSpotify,
  notifier: Notifier,
): Promise<{ albumId: string | null; title: string; spotifyAlbumId: string }> {
  const playback = await spotify.getCurrentlyPlaying();
  const item = playback?.item;
  const spotifyAlbumId = item?.type === "track" && !item.is_local ? stripNul(item.album?.id) : null;
  if (!playback?.is_playing || item?.type !== "track" || !spotifyAlbumId) {
    throw new SpotifyError("No eligible Spotify track is currently playing.", 409);
  }
  const now = new Date();
  const value = {
    spotifyAlbumId,
    expiresAt: new Date(now.getTime() + trackingOverrideTtlMs).toISOString(),
  };
  await db.insert(appSettings).values({ key: trackingOverrideKey, value, updatedAt: now }).onConflictDoUpdate({
    target: appSettings.key,
    set: { value, updatedAt: now },
  });
  await pollSpotifyPlayback(db, spotify, notifier);
  const [stored] = await db.select({ value: appSettings.value }).from(appSettings).where(eq(appSettings.key, livePlaybackKey));
  const albumId = (stored?.value as { albumId?: string | null } | undefined)?.albumId ?? null;
  return { albumId, title: stripNul(item.album.name) || "Album", spotifyAlbumId };
}

export async function overridePublishCurrent(
  db: Database,
  spotify: PollSpotify,
  notifier: Notifier,
): Promise<{ albumId: string; title: string; alreadyPublished: boolean }> {
  const playback = await spotify.getCurrentlyPlaying();
  const item = playback?.item;
  const spotifyAlbumId = item?.type === "track" && !item.is_local ? stripNul(item.album?.id) : null;
  if (!playback?.is_playing || item?.type !== "track" || !spotifyAlbumId) {
    throw new SpotifyError("No eligible Spotify track is currently playing.", 409);
  }
  const now = new Date();
  const result = await db.transaction(async (tx) => {
    await lockSpotifyCatalog(tx);
    const aliases = await getMergedSpotifyAlbumAliases(tx);
    let album = await findAlbum(tx, spotifyAlbumId, aliases.get(spotifyAlbumId), {
      title: item.album.name,
      credits: spotifyAlbumCredits(item.album.artists ?? []),
    });
    if (!album) {
      album = (await importSpotifyAlbum(tx, {
        ...item.album,
        id: spotifyAlbumId,
        album_type: item.album.album_type ?? "album",
        total_tracks: item.album.total_tracks ?? 1,
      })).album;
    }
    const alreadyPublished = album.status !== "listen_to" && album.status !== "in_progress";
    if (alreadyPublished) {
      return { albumId: album.id, title: album.title, alreadyPublished: true, notice: null };
    }
    const [updated] = await tx.update(albums).set({
      status: "pending_review",
      listenCount: sql`${albums.listenCount} + 1`,
      firstListenedAt: sql`coalesce(${albums.firstListenedAt}, ${now.toISOString()}::timestamptz)`,
      lastListenedAt: now,
      updatedAt: now,
    }).where(eq(albums.id, album.id)).returning({ coverUrl: albums.coverUrl });

    await tx.insert(listenEvents).values({
      albumId: album.id,
      source: "manual",
      listenedAt: now,
      tracksPlayed: null,
      totalTracks: album.totalTracks ?? item.album.total_tracks ?? null,
      completionRatio: null,
    });
    await tx.delete(inProgressTracks).where(eq(inProgressTracks.albumId, album.id));
    await tx.delete(appSettings).where(eq(appSettings.key, trackingOverrideKey));
    const credits = await albumCredits(tx, album.id);
    return {
      albumId: album.id,
      title: album.title,
      alreadyPublished: false,
      notice: {
        albumId: album.id,
        title: album.title,
        coverUrl: updated?.coverUrl ?? null,
        artistName: credits.map(({ name }) => name).join(", "),
      },
    };
  });
  if (result.notice) {
    try {
      await notifier(result.notice);
    } catch {
      console.error("Spotify listen notification failed");
    }
  }
  return { albumId: result.albumId, title: result.title, alreadyPublished: result.alreadyPublished };
}

export async function syncSavedLibrary(db: Database, spotify: Pick<SpotifyClient, "getSavedAlbums">) {
  let imported = 0;
  let offset = 0;
  for (;;) {
    const page = await spotify.getSavedAlbums(50, offset);
    const nextOffset = page.offset + page.items.length;
    if (page.offset !== offset || (page.next && nextOffset <= offset)) {
      throw new SpotifyError("Spotify returned an invalid saved albums offset. Retry the sync.", 502);
    }
    if (page.items.length) {
      imported += await db.transaction(async (tx) => {
        await lockSpotifyCatalog(tx);
        const ignored = await getIgnoredLibrarySpotifyIds(tx);
        const credits = await readCatalogCredits(tx);
        const catalog = await tx.select({
          id: albums.id, title: albums.title, spotifyId: albums.spotifyId,
          releaseYear: albums.releaseYear, totalTracks: albums.totalTracks,
        }).from(albums);
        const existingIds = new Set(catalog.map(({ spotifyId }) => spotifyId));
        const byTitle = Map.groupBy(catalog.map(({ id, ...row }) => ({ ...row, credits: primaryCredits(credits.get(id) ?? []) })),
          ({ title }) => normalizeExactTitle(title));
        let count = 0;
        for (const { album } of page.items) {
          const spotifyId = album ? stripNul(album.id) : "";
          if (!album || !spotifyId || ignored.has(spotifyId) || existingIds.has(spotifyId)) continue;
          const title = normalizeExactTitle(album.name);
          const sourceCredits = spotifyAlbumCredits(album.artists);
          const edition = { totalTracks: album.total_tracks, releaseYear: spotifyReleaseYear(album.release_date) };
          const exact = byTitle.get(title) ?? [];
          if (title && exact.some((row) => sameAlbumCredits(sourceCredits, row.credits) && !conflictingEditionMetadata(edition, row))) continue;
          const result = await importSpotifyAlbum(tx, album);
          if (!result.inserted) continue;
          await updateAlbumMetadataVector(tx, result.album.id);
          await queueListeningJobs(tx, result.album.id, true);
          exact.push({ title: album.name, spotifyId, credits: sourceCredits, ...edition });
          byTitle.set(title, exact);
          existingIds.add(spotifyId);
          count++;
        }
        return count;
      });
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
  // Commit each page before fetching the next one so enrichment can start during the scan.
  const result = await syncSavedLibrary(db, spotify);
  const value = Date.now();
  await tx.insert(appSettings).values({ key: spotifyLibrarySyncKey, value }).onConflictDoUpdate({
    target: appSettings.key, set: { value, updatedAt: new Date(value) },
  });
  return result;
}
