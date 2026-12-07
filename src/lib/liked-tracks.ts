import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { setTimeout as delay } from "node:timers/promises";

import type { getDatabase } from "@/db";
import { albumArtists, appSettings, artists, tracks } from "@/db/schema";
import { isSpotifyError, SpotifyError, type SpotifyClient } from "@/lib/spotify";

type Database = ReturnType<typeof getDatabase>["db"];
type SyncState = { lastAddedAt: string | null; lastFullSyncAt: string; total: number };

const stateKey = "spotify_liked_tracks_sync";
const fullSyncIntervalMs = 24 * 60 * 60_000;
const pageSize = 50;

function trackKey(artist: string, title: string) {
  const normalize = (value: string) => value.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
  return JSON.stringify([normalize(artist), normalize(title)]);
}

export function syncLikedTracks(
  db: Database,
  spotify: Pick<SpotifyClient, "getSavedTracks">,
  { requestDelayMs = 1_000, forceFull = false } = {},
) {
  return db.transaction(async (tx) => {
    const lock = await tx.execute<{ acquired: boolean }>(sql`select pg_try_advisory_xact_lock(781935501, 3) as acquired`);
    if (!lock.rows[0]?.acquired) return { skipped: true };

    const [stored] = await tx.select({ value: appSettings.value }).from(appSettings).where(eq(appSettings.key, stateKey));
    const previous = stored?.value as SyncState | undefined;
    let nextRequestAt = 0;
    async function getPage(offset: number) {
      for (let attempt = 0; ; attempt++) {
        const wait = nextRequestAt - Date.now();
        if (wait > 0) await delay(wait);
        try {
          const page = await spotify.getSavedTracks(pageSize, offset);
          nextRequestAt = Date.now() + requestDelayMs;
          return page;
        } catch (error) {
          if (attempt > 0 || !isSpotifyError(error) || error.status !== 429) throw error;
          nextRequestAt = Math.max(Date.now() + requestDelayMs, error.retryAt ?? Date.now() + 30_000);
          // Let the scheduler use Retry-After for longer cooldowns.
          if (nextRequestAt - Date.now() > 60_000) throw error;
        }
      }
    }

    const firstPage = await getPage(0);
    let page = firstPage;
    const total = firstPage.total;
    const full = forceFull || !previous || !(Date.now() - Date.parse(previous.lastFullSyncAt) < fullSyncIntervalMs)
      || total < previous.total;
    const cutoff = !full && previous.lastAddedAt ? Date.parse(previous.lastAddedAt) : -Infinity;
    let lastAddedAt = full ? null : previous.lastAddedAt;
    const spotifyIds = new Set<string>();
    const artistIdsByNameAndTitle = new Map<string, Set<string | null>>();
    let offset = 0;

    while (true) {
      const end = offset + page.items.length;
      if (page.offset !== offset || page.total !== total || end > total
        || (page.next ? end === offset || end === total : end !== total)) {
        throw new SpotifyError("Spotify saved tracks changed during pagination. Retry the sync.", 502);
      }

      let reachedCutoff = false;
      for (const { added_at, track } of page.items) {
        const addedAt = Date.parse(added_at);
        if (addedAt < cutoff) {
          reachedCutoff = true;
          break;
        }
        if (!lastAddedAt || addedAt > Date.parse(lastAddedAt)) lastAddedAt = added_at;
        if (!track) continue;
        if (track.id) spotifyIds.add(track.id);
        if (track.linked_from?.id) spotifyIds.add(track.linked_from.id);
        for (const artist of track.artists) {
          const key = trackKey(artist.name, track.name);
          const ids = artistIdsByNameAndTitle.get(key) ?? new Set<string | null>();
          ids.add(artist.id || null);
          artistIdsByNameAndTitle.set(key, ids);
        }
      }
      if (reachedCutoff || !page.next) break;
      offset = end;
      page = await getPage(offset);
    }

    if (full && offset > 0) {
      const head = await getPage(0);
      if (head.offset !== 0 || head.total !== total || !head.next || head.items.length !== firstPage.items.length ||
          head.items.some(({ added_at, track }, index) => {
            const original = firstPage.items[index];
            return added_at !== original.added_at || track?.id !== original.track?.id ||
              track?.linked_from?.id !== original.track?.linked_from?.id;
          })) {
        throw new SpotifyError("Spotify saved tracks changed during pagination. Retry the sync.", 502);
      }
    }

    let updated = 0;
    if (full || spotifyIds.size || artistIdsByNameAndTitle.size) {
      const catalog = await tx.select({
        id: tracks.id, spotifyId: tracks.spotifyId, liked: tracks.spotifyLiked,
        title: tracks.title, artist: artists.name, artistSpotifyId: artists.spotifyId,
      }).from(tracks)
        .leftJoin(albumArtists, eq(albumArtists.albumId, tracks.albumId))
        .leftJoin(artists, eq(artists.id, albumArtists.artistId))
        .where(full ? undefined : eq(tracks.spotifyLiked, false));
      const matches = new Set<string>();
      const existing = new Map<string, boolean>();
      for (const track of catalog) {
        existing.set(track.id, track.liked);
        const artistIds = track.artist ? artistIdsByNameAndTitle.get(trackKey(track.artist, track.title)) : undefined;
        if ((track.spotifyId && spotifyIds.has(track.spotifyId))
          || (artistIds && (!track.artistSpotifyId || artistIds.has(null) || artistIds.has(track.artistSpotifyId)))) {
          matches.add(track.id);
        }
      }

      for (const liked of [true, false]) {
        if (!full && !liked) break;
        const changed = [...existing].filter(([id, wasLiked]) => wasLiked !== liked && matches.has(id) === liked)
          .map(([id]) => id);
        for (let start = 0; start < changed.length; start += 1_000) {
          const result = await tx.update(tracks).set({ spotifyLiked: liked })
            .where(and(inArray(tracks.id, changed.slice(start, start + 1_000)), ne(tracks.spotifyLiked, liked)));
          updated += result.rowCount ?? 0;
        }
      }
    }

    const now = new Date();
    const value: SyncState = { lastAddedAt, lastFullSyncAt: full ? now.toISOString() : previous.lastFullSyncAt, total };
    await tx.insert(appSettings).values({ key: stateKey, value, updatedAt: now }).onConflictDoUpdate({
      target: appSettings.key, set: { value, updatedAt: now },
    });
    return { skipped: false, full, updated, total };
  });
}
