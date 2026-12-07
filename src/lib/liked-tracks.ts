import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { setTimeout as delay } from "node:timers/promises";

import type { getDatabase } from "@/db";
import { albumArtists, albums, appSettings, artists, tracks } from "@/db/schema";
import { isSpotifyError, SpotifyError, type SpotifyClient } from "@/lib/spotify";

type Database = ReturnType<typeof getDatabase>["db"];
type SyncState = { lastAddedAt: string | null; lastFullSyncAt: string; total: number };

export const likedTracksSyncKey = "spotify_liked_tracks_sync";
export const likedAlbumsCacheKey = "spotify_liked_albums_cache";
const fullSyncIntervalMs = 24 * 60 * 60_000;
const pageSize = 50;

type LikedTrack = { spotifyId: string | null; title: string; addedAt: string };
export type LikedAlbum = {
  spotifyId: string;
  title: string;
  artistNames: string[];
  artistSpotifyIds: string[];
  albumType: "album" | "single" | "compilation" | null;
  totalTracks: number | null;
  releaseDate: string | null;
  coverUrl: string | null;
  spotifyUrl: string | null;
  likedTracks: LikedTrack[];
};
export type LikedAlbumsCache = Record<string, LikedAlbum>;

function dedupeLikedTracks(tracks: LikedTrack[]) {
  const byKey = new Map<string, LikedTrack>();
  for (const track of tracks) {
    const key = track.spotifyId ?? JSON.stringify([track.title, track.addedAt]);
    const existing = byKey.get(key);
    if (!existing || Date.parse(track.addedAt) >= Date.parse(existing.addedAt)) byKey.set(key, track);
  }
  return [...byKey.values()];
}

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

    const stored = await tx.select({ key: appSettings.key, value: appSettings.value }).from(appSettings)
      .where(inArray(appSettings.key, [likedTracksSyncKey, likedAlbumsCacheKey]));
    const previous = stored.find(({ key }) => key === likedTracksSyncKey)?.value as SyncState | undefined;
    const cached = stored.find(({ key }) => key === likedAlbumsCacheKey)?.value as LikedAlbumsCache | undefined;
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
    const full = forceFull || !cached || !previous || !(Date.now() - Date.parse(previous.lastFullSyncAt) < fullSyncIntervalMs)
      || total < previous.total;
    const cutoff = !full && previous.lastAddedAt ? Date.parse(previous.lastAddedAt) : -Infinity;
    let lastAddedAt = full ? null : previous.lastAddedAt;
    const spotifyIds = new Set<string>();
    const scannedAlbums = new Map<string, LikedAlbum>();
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
        const album = track.album;
        if (album?.id) {
          const credits = album.artists?.length ? album.artists : track.artists;
          const entry = scannedAlbums.get(album.id) ?? {
            spotifyId: album.id,
            title: album.name,
            artistNames: credits.map(({ name }) => name),
            artistSpotifyIds: credits.flatMap(({ id }) => id ? [id] : []),
            albumType: album.album_type ?? null,
            totalTracks: album.total_tracks ?? null,
            releaseDate: album.release_date ?? null,
            coverUrl: album.images?.[0]?.url ?? null,
            spotifyUrl: album.external_urls?.spotify ?? null,
            likedTracks: [],
          };
          entry.likedTracks.push({ spotifyId: track.linked_from?.id || track.id, title: track.name, addedAt: added_at });
          scannedAlbums.set(album.id, entry);
        }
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
              track?.linked_from?.id !== original.track?.linked_from?.id || track?.album?.id !== original.track?.album?.id;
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
    const settings: (typeof appSettings.$inferInsert)[] = [{ key: likedTracksSyncKey, value, updatedAt: now }];
    if (full || scannedAlbums.size) {
      const cache = new Map(Object.entries(full ? {} : cached ?? {}));
      for (const [id, entry] of scannedAlbums) {
        entry.likedTracks = dedupeLikedTracks([...(cache.get(id)?.likedTracks ?? []), ...entry.likedTracks]);
        cache.set(id, entry);
      }
      settings.push({ key: likedAlbumsCacheKey, value: Object.fromEntries(cache), updatedAt: now });

      // Backfill missing albums.spotify_id (and spotify_url) when an album in the catalog
      // has no spotify_id yet and uniquely matches a liked-song album by exact title + primary artist.
      const missingSpotifyAlbums = await tx.select({
        id: albums.id, title: albums.title, spotifyUrl: albums.spotifyUrl, artist: artists.name,
      }).from(albums)
        .innerJoin(albumArtists, and(eq(albumArtists.albumId, albums.id), eq(albumArtists.position, 0)))
        .innerJoin(artists, eq(artists.id, albumArtists.artistId))
        .where(isNull(albums.spotifyId));
      if (missingSpotifyAlbums.length) {
        const usedIds = new Set(
          (await tx.select({ spotifyId: albums.spotifyId }).from(albums))
            .map(({ spotifyId }) => spotifyId)
            .filter((id): id is string => typeof id === "string"),
        );
        const byKey = new Map<string, LikedAlbum[]>();
        for (const entry of cache.values()) {
          const primary = entry.artistNames[0];
          if (!primary) continue;
          const key = trackKey(primary, entry.title);
          const list = byKey.get(key) ?? [];
          list.push(entry);
          byKey.set(key, list);
        }
        for (const row of missingSpotifyAlbums) {
          const candidates = (byKey.get(trackKey(row.artist, row.title)) ?? [])
            .filter((entry) => !usedIds.has(entry.spotifyId));
          if (candidates.length !== 1) continue;
          const [match] = candidates;
          await tx.update(albums).set({
            spotifyId: match.spotifyId,
            spotifyUrl: row.spotifyUrl ?? match.spotifyUrl,
            updatedAt: now,
          }).where(and(eq(albums.id, row.id), isNull(albums.spotifyId)));
          usedIds.add(match.spotifyId);
        }
      }
    }
    await tx.insert(appSettings).values(settings).onConflictDoUpdate({
      target: appSettings.key, set: { value: sql`excluded.value`, updatedAt: now },
    });
    return { skipped: false, full, updated, total };
  });
}
