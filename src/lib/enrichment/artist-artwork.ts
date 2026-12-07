import { setTimeout as delay } from "node:timers/promises";

import { and, desc, eq, isNotNull, isNull, or, sql } from "drizzle-orm";

import { albumArtists, albums, appSettings, artists, jobs } from "@/db/schema";
import { CmsError } from "@/lib/cms-api";
import { getSpotifyClient, isSpotifyError, spotifyCatalogConfigured, type SpotifyClient } from "@/lib/spotify";

import type { Database } from "./catalog";
import { downloadImage } from "./media-download";
import { httpsUrl } from "./provider-utils";
import { fetchSpotifyArtistImage, linkedSpotifyArtistIds, resolveSpotifyArtistArtwork } from "./spotify-artwork";

type FetchArtistImage = (spotifyId: string) => Promise<string | null>;
const artworkSettingPrefix = "spotify_artwork:";
const artworkMissPrefix = "artist_artwork_miss:";
const spotifyIdMissPrefix = "artist_spid_miss:";
const dayMs = 24 * 60 * 60 * 1_000;
const retryDelayMs = 15 * 60 * 1_000;
const inlineRetryMs = 30_000;
const imageUnlocked = sql`${artists.lockedFields}->'image' is distinct from 'true'::jsonb`;
const missingImage = and(isNull(artists.imagePath), isNull(artists.imageUrl));

async function waitUntil(timestamp: number) {
  while (timestamp > Date.now()) {
    await delay(Math.min(timestamp - Date.now(), 2_147_483_647));
  }
}

type BackfillOptions = { batchSize?: number; requestDelayMs?: number; missCooldownDays?: number };

function artistBackfillCandidates(db: Database, batchSize: number, missCooldownDays: number, missPrefix: string) {
  const spotifyIdOnly = missPrefix === spotifyIdMissPrefix;
  return db.select({
    id: artists.id, name: artists.name, spotifyId: artists.spotifyId,
    revision: sql<string>`${artists.updatedAt}::text`,
  }).from(artists)
    .leftJoin(appSettings, and(
      eq(appSettings.key, sql`${missPrefix} || ${artists.id}::text`),
      sql`${appSettings.updatedAt} > now() - case when ${appSettings.value}->'failed' = 'true'::jsonb
        then interval '2 days' else ${missCooldownDays} * interval '1 day' end`,
    ))
    .leftJoin(albumArtists, eq(albumArtists.artistId, artists.id))
    .leftJoin(albums, eq(albums.id, albumArtists.albumId))
    .where(and(
      isNull(appSettings.key),
      spotifyIdOnly ? and(isNull(artists.spotifyId), isNotNull(albums.spotifyId)) : and(missingImage, imageUnlocked),
    ))
    .groupBy(artists.id)
    .orderBy(
      sql`bool_or(${albums.status} in ('reviewed', 'pending_review')) desc nulls last`,
      sql`max(${albums.lastListenedAt}) desc nulls last`,
      sql`max(${albums.updatedAt}) desc nulls last`,
      artists.id,
    ).limit(batchSize);
}

async function linkedAlbumIds(db: Database, artistId: string) {
  const rows = await db.select({ spotifyId: albums.spotifyId }).from(albumArtists)
    .innerJoin(albums, eq(albumArtists.albumId, albums.id))
    .where(and(eq(albumArtists.artistId, artistId), isNotNull(albums.spotifyId)))
    .orderBy(sql`${albums.lastListenedAt} desc nulls last`, desc(albums.updatedAt), albums.id)
    .limit(5);
  return rows.flatMap(({ spotifyId }) => spotifyId ? [spotifyId] : []);
}

async function recordMiss(db: Database, key: string, failed = false) {
  const now = new Date();
  const value = failed ? { failed: true } : {};
  await db.insert(appSettings).values({ key, value, updatedAt: now }).onConflictDoUpdate({
    target: appSettings.key, set: { value, updatedAt: now },
  });
}

function isUniqueConflict(error: unknown) {
  const cause = error instanceof Error ? error.cause ?? error : error;
  return cause && typeof cause === "object" && "code" in cause && cause.code === "23505";
}

async function retrySpotifyLookup<T>(lookup: () => Promise<T>, requestDelayMs = 0) {
  try {
    return await lookup();
  } catch (error) {
    if (!isSpotifyError(error) || error.status !== 429) throw error;
    const now = Date.now();
    const retryAt = Math.max(now + requestDelayMs, error.retryAt ?? now + inlineRetryMs);
    if (retryAt - now > inlineRetryMs) throw error;
    await waitUntil(retryAt);
    return lookup();
  }
}

function pacedSpotifyLookup(requestDelayMs: number) {
  let nextRequestAt = 0;
  return async <T>(lookup: () => Promise<T>) => {
    await waitUntil(nextRequestAt);
    try {
      return await retrySpotifyLookup(lookup, requestDelayMs);
    } catch (error) {
      if (isSpotifyError(error) && error.status === 429) throw error;
      if ((isSpotifyError(error) && error.status === 404) || (error instanceof CmsError && error.status === 409)) {
        return null;
      }
      return undefined;
    } finally {
      nextRequestAt = Date.now() + requestDelayMs;
    }
  };
}

export async function backfillMissingArtistArtwork(db: Database, {
  batchSize = 30,
  requestDelayMs = 1_500,
  missCooldownDays = 14,
  resolveArtwork = resolveSpotifyArtistArtwork,
  storeRemoteImage = downloadImage,
}: BackfillOptions & {
  resolveArtwork?: typeof resolveSpotifyArtistArtwork;
  storeRemoteImage?: (url: string) => Promise<string | null>;
} = {}) {
  const candidates = await artistBackfillCandidates(db, batchSize, missCooldownDays, artworkMissPrefix);
  const lookup = pacedSpotifyLookup(requestDelayMs);
  for (const artist of candidates) {
    const albumIds = artist.spotifyId ? [] : await linkedAlbumIds(db, artist.id);
    const key = artworkMissPrefix + artist.id;
    const resolved = await lookup(() => resolveArtwork(artist, undefined, albumIds));
    if (resolved === undefined) {
      await recordMiss(db, key, true);
      continue;
    }

    const candidateUrl = resolved?.imageUrl;
    if (!candidateUrl) {
      await recordMiss(db, key);
      continue;
    }

    const observed = and(
      eq(appSettings.key, artworkSettingPrefix + artist.id),
      sql`${appSettings.value}->>'url' = ${candidateUrl}`,
    );
    if (await db.$count(appSettings, observed)) {
      await recordMiss(db, key);
      continue;
    }

    const imagePath = await storeRemoteImage(candidateUrl).catch(() => null);
    if (!imagePath) {
      await recordMiss(db, key, true);
      continue;
    }
    const saveArtwork = (spotifyId?: string) => db.transaction(async (tx) => {
      const [updated] = await tx.update(artists).set({
        imagePath,
        imageUrl: candidateUrl,
        spotifyId,
        pendingImageUrl: null,
        pendingImageDetectedAt: null,
        updatedAt: new Date(),
      }).where(and(
        eq(artists.id, artist.id),
        missingImage,
        imageUnlocked,
        sql`${artists.updatedAt} = ${artist.revision}::timestamptz`,
        sql`not exists (select 1 from ${appSettings} where ${observed})`,
      )).returning({ id: artists.id });
      if (updated) await tx.delete(appSettings).where(eq(appSettings.key, key));
    });
    const spotifyId = artist.spotifyId ? undefined : resolved?.spotifyId ?? undefined;
    try {
      await saveArtwork(spotifyId);
    } catch (error) {
      if (!spotifyId || !isUniqueConflict(error)) throw error;
      await saveArtwork();
    }
  }
}

export async function backfillMissingArtistSpotifyIds(db: Database, {
  batchSize = 50,
  requestDelayMs = 1_500,
  missCooldownDays = 14,
  spotify,
}: BackfillOptions & { spotify?: Pick<SpotifyClient, "getAlbum"> } = {}) {
  const candidates = await artistBackfillCandidates(db, batchSize, missCooldownDays, spotifyIdMissPrefix);
  const lookup = pacedSpotifyLookup(requestDelayMs);
  for (const artist of candidates) {
    const albumIds = await linkedAlbumIds(db, artist.id);
    if (!albumIds.length) continue;
    const key = spotifyIdMissPrefix + artist.id;
    const spotifyId = await lookup(async () => {
      for await (const id of linkedSpotifyArtistIds(artist, spotify ?? getSpotifyClient(), albumIds)) return id;
      return null;
    });
    if (!spotifyId) {
      await recordMiss(db, key, spotifyId === undefined);
      continue;
    }

    try {
      await db.transaction(async (tx) => {
        const [updated] = await tx.update(artists).set({ spotifyId, updatedAt: new Date() }).where(and(
          eq(artists.id, artist.id),
          isNull(artists.spotifyId),
          sql`${artists.updatedAt} = ${artist.revision}::timestamptz`,
        )).returning({ id: artists.id });
        if (updated) await tx.delete(appSettings).where(eq(appSettings.key, key));
      });
    } catch (error) {
      if (!isUniqueConflict(error)) throw error;
      await recordMiss(db, key);
    }
  }
}

export class ArtistNotFound extends Error {
  constructor() {
    super("Artist not found.");
  }
}

type ArtworkCheckOptions = { artistId?: string; skipMissingImages?: boolean };

export function checkArtistArtworkUpdates(db: Database, fetchImage: FetchArtistImage, options?: ArtworkCheckOptions) {
  return runArtistArtworkCheck(db, fetchImage, options);
}

async function runArtistArtworkCheck(
  db: Database, fetchImage: FetchArtistImage, { artistId, skipMissingImages, backfill }: ArtworkCheckOptions & {
    backfill?: () => Promise<void>;
  } = {},
) {
  const catalog = await db.select({
    id: artists.id, spotifyId: artists.spotifyId, imageUrl: artists.imageUrl, lockedFields: artists.lockedFields,
    pendingImageUrl: artists.pendingImageUrl,
    revision: sql<string>`${artists.updatedAt}::text`,
    observedUrl: sql<string | null>`case when ${appSettings.value}->>'spotifyId' = ${artists.spotifyId}
      then ${appSettings.value}->>'url' end`,
  }).from(artists)
    .leftJoin(appSettings, eq(appSettings.key, sql`${artworkSettingPrefix} || ${artists.id}::text`))
    .where(artistId ? eq(artists.id, artistId) : and(
      isNotNull(artists.spotifyId),
      skipMissingImages ? or(isNotNull(artists.imagePath), isNotNull(artists.imageUrl)) : undefined,
    ))
    .orderBy(artists.id);
  if (artistId && !catalog.length) throw new ArtistNotFound();

  const result = { checked: 0, queued: 0, skippedLocked: 0, failed: 0 };
  const payload = () => ({ ...result, ...(artistId && { artistId }) });
  try {
    for (const artist of catalog) {
      if (!artist.spotifyId) continue;
      if (artist.lockedFields.image === true) {
        result.skippedLocked++;
        continue;
      }

      result.checked++;
      let image: string | undefined;
      const lookup = () => fetchImage(artist.spotifyId!);
      try {
        image = httpsUrl(await (artistId ? lookup() : retrySpotifyLookup(lookup)));
      } catch (error) {
        if (isSpotifyError(error) && error.status === 404) continue;
        result.failed++;
        if (artistId || (isSpotifyError(error) && error.status === 429)) throw error;
      }
      if (!image || image === artist.pendingImageUrl) continue;

      // Keep rejected Spotify images dismissed until Spotify changes the URL again.
      const latest = image === artist.imageUrl;
      const observed = { spotifyId: artist.spotifyId, url: image };
      if (latest ? !artist.pendingImageUrl && !artist.observedUrl : artist.observedUrl === image) continue;

      const queued = await db.transaction(async (tx) => {
        const now = new Date();
        const [updated] = await tx.update(artists).set({
          pendingImageUrl: latest ? null : image,
          pendingImageDetectedAt: latest ? null : now,
          updatedAt: now,
        }).where(and(
          eq(artists.id, artist.id),
          eq(artists.spotifyId, artist.spotifyId!),
          imageUnlocked,
          sql`${artists.updatedAt} = ${artist.revision}::timestamptz`,
          sql`${artists.imageUrl} is not distinct from ${artist.imageUrl}`,
          sql`${artists.pendingImageUrl} is not distinct from ${artist.pendingImageUrl}`,
        )).returning({ id: artists.id });
        if (!updated) return false;

        const key = artworkSettingPrefix + artist.id;
        if (latest) {
          await tx.delete(appSettings).where(eq(appSettings.key, key));
          return false;
        }
        await tx.insert(appSettings).values({ key, value: observed }).onConflictDoUpdate({
          target: appSettings.key, set: { value: observed, updatedAt: now },
        });
        return true;
      });
      if (queued) result.queued++;
    }
    await backfill?.();
  } catch (error) {
    const rateLimited = isSpotifyError(error) && error.status === 429;
    await db.insert(jobs).values({
      type: "check_artist_artwork", status: "failed", attempts: 1, payload: payload(),
      lastError: rateLimited ? "Spotify rate limit reached." : "Artist artwork check failed.",
      runAfter: new Date(rateLimited && error.retryAt ? error.retryAt : Date.now() + retryDelayMs),
    });
    throw error;
  }

  await db.insert(jobs).values({ type: "check_artist_artwork", status: "completed", attempts: 1, payload: payload() });
  return result;
}

export async function runDailyArtistArtworkCheck(db: Database, fetchImage?: FetchArtistImage) {
  if (!fetchImage && !(await spotifyCatalogConfigured(db))) return;

  // The scheduler calls this periodically. Only one process can scan at a time.
  return db.transaction(async (tx) => {
    const lock = await tx.execute<{ acquired: boolean }>(sql`select pg_try_advisory_xact_lock(781935501, 1) as acquired`);
    if (!lock.rows[0]?.acquired) return;
    const [last] = await tx.select({ status: jobs.status, finishedAt: jobs.updatedAt, runAfter: jobs.runAfter }).from(jobs)
      .where(and(eq(jobs.type, "check_artist_artwork"), sql`not (${jobs.payload} ? 'artistId')`))
      .orderBy(desc(jobs.updatedAt)).limit(1);
    if (last && Date.now() < (last.status === "completed" ? last.finishedAt.getTime() + dayMs : last.runAfter.getTime())) return;

    // Scan via the pool so only short transactions lock artist rows.
    return runArtistArtworkCheck(db, fetchImage ?? fetchSpotifyArtistImage, {
      skipMissingImages: !fetchImage,
      backfill: fetchImage ? undefined : async () => {
        await backfillMissingArtistArtwork(db);
        await backfillMissingArtistSpotifyIds(db);
      },
    });
  });
}
