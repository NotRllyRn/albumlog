import { setTimeout as delay } from "node:timers/promises";

import { and, desc, eq, isNotNull, sql } from "drizzle-orm";

import { appSettings, artists, jobs } from "@/db/schema";
import { isSpotifyError, spotifyCatalogConfigured } from "@/lib/spotify";

import type { Database } from "./catalog";
import { httpsUrl } from "./provider-utils";
import { fetchSpotifyArtistImage } from "./spotify-artwork";

type FetchArtistImage = (spotifyId: string) => Promise<string | null>;
const artworkSettingPrefix = "spotify_artwork:";
const dayMs = 24 * 60 * 60 * 1_000;
const retryDelayMs = 15 * 60 * 1_000;

export class ArtistNotFound extends Error {
  constructor() {
    super("Artist not found.");
  }
}

export async function checkArtistArtworkUpdates(
  db: Database, fetchImage: FetchArtistImage, { artistId }: { artistId?: string } = {},
) {
  const catalog = await db.select({
    id: artists.id, spotifyId: artists.spotifyId, imageUrl: artists.imageUrl, lockedFields: artists.lockedFields,
    pendingImageUrl: artists.pendingImageUrl,
    revision: sql<string>`${artists.updatedAt}::text`,
    observedUrl: sql<string | null>`case when ${appSettings.value}->>'spotifyId' = ${artists.spotifyId}
      then ${appSettings.value}->>'url' end`,
  }).from(artists)
    .leftJoin(appSettings, eq(appSettings.key, sql`${artworkSettingPrefix} || ${artists.id}::text`))
    .where(artistId ? eq(artists.id, artistId) : isNotNull(artists.spotifyId))
    .orderBy(artists.id);
  if (artistId && !catalog.length) throw new ArtistNotFound();

  const result = { checked: 0, queued: 0, skippedLocked: 0, failed: 0 };
  let nextRequestAt = 0;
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
      for (let attempt = 0; attempt < 2; attempt++) {
        while (nextRequestAt > Date.now()) {
          await delay(Math.min(nextRequestAt - Date.now(), 2_147_483_647));
        }
        try {
          image = httpsUrl(await fetchImage(artist.spotifyId));
          break;
        } catch (error) {
          if (isSpotifyError(error) && error.status === 404) break;
          if (artistId) throw error;
          if (isSpotifyError(error) && error.status === 429) {
            nextRequestAt = error.retryAt ?? Date.now() + 30_000;
            if (attempt === 0) continue;
          }
          result.failed++;
          break;
        }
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
          sql`${artists.lockedFields}->'image' is distinct from 'true'::jsonb`,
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
  } catch (error) {
    await db.insert(jobs).values({
      type: "check_artist_artwork", status: "failed", attempts: 1, payload: payload(),
      lastError: "Artist artwork check failed.",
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
    const [last] = await tx.select({ status: jobs.status, finishedAt: jobs.updatedAt }).from(jobs)
      .where(and(eq(jobs.type, "check_artist_artwork"), sql`not (${jobs.payload} ? 'artistId')`))
      .orderBy(desc(jobs.updatedAt)).limit(1);
    if (last && Date.now() - last.finishedAt.getTime() < (last.status === "completed" ? dayMs : retryDelayMs)) return;

    // Scan via the pool so only short transactions lock artist rows.
    return checkArtistArtworkUpdates(db, fetchImage ?? fetchSpotifyArtistImage);
  });
}
