import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import { setTimeout as delay } from "node:timers/promises";

import type { getDatabase } from "@/db";
import { albumArtists, albums, appSettings, artists, tracks } from "@/db/schema";
import { conflictingEditionMetadata, normalizeArtistName, normalizeExactTitle, sameAlbumCredits, spotifyAlbumCredits,
  spotifyReleaseYear, type ArtistIdentity } from "@/lib/album-identity";
import { primaryCredits, readCatalogCredits, type Transaction } from "@/lib/enrichment/catalog";
import { isProviderFieldLocked } from "@/lib/field-locks";
import { isSpotifyError, SpotifyError, type SpotifyClient, type SpotifySavedTracksPage } from "@/lib/spotify";
import { getIgnoredLibrarySpotifyIds, lockSpotifyCatalog } from "@/lib/spotify-catalog";

type Database = ReturnType<typeof getDatabase>["db"];
type SyncState = { lastAddedAt: string | null; lastFullSyncAt: string; total: number; boundaryTracks?: string[] };
type SavedTrack = SpotifySavedTracksPage["items"][number];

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
  primaryArtistSpotifyId?: string | null;
  artistCredits?: ArtistIdentity[];
  albumType: "album" | "single" | "compilation" | null;
  totalTracks: number | null;
  releaseDate: string | null;
  coverUrl: string | null;
  spotifyUrl: string | null;
  likedTracks: LikedTrack[];
};
export type LikedAlbumsCache = Record<string, LikedAlbum>;

export function likedAlbumCredits(album: LikedAlbum) {
  if (album.artistCredits) return album.artistCredits;
  if (album.artistNames.length === album.artistSpotifyIds.length) {
    return album.artistNames.map((artistName, index) => ({ artistName, artistSpotifyId: album.artistSpotifyIds[index] }));
  }
  // Older caches stored only nonempty IDs, so the positions of missing IDs are unknown.
  if (!album.artistNames.length) return album.artistSpotifyIds.map((artistSpotifyId) => ({ artistName: null, artistSpotifyId }));
  return album.artistNames.map((artistName, index) => ({ artistName, artistSpotifyId: index === 0 ? album.primaryArtistSpotifyId ?? null : null }));
}

function dedupeLikedTracks(tracks: LikedTrack[]) {
  const byKey = new Map<string, LikedTrack>();
  for (const track of tracks) {
    const key = track.spotifyId ?? JSON.stringify([normalizeExactTitle(track.title), Date.parse(track.addedAt)]);
    const existing = byKey.get(key);
    if (!existing || Date.parse(track.addedAt) >= Date.parse(existing.addedAt)) byKey.set(key, track);
  }
  return [...byKey.values()];
}

function trackKey(artist: string, title: string) {
  return JSON.stringify([normalizeArtistName(artist), normalizeExactTitle(title)]);
}

async function backfillLikedAlbumIds(tx: Transaction, cache: Map<string, LikedAlbum>, now: Date) {
  const catalog = await tx.select({
    id: albums.id, title: albums.title, spotifyId: albums.spotifyId, releaseYear: albums.releaseYear, totalTracks: albums.totalTracks,
  }).from(albums).orderBy(asc(albums.id));
  if (!catalog.some(({ spotifyId }) => !spotifyId)) return;

  const credits = await readCatalogCredits(tx);
  const usedIds = new Set(catalog.map(({ spotifyId }) => spotifyId));
  const ignoredIds = await getIgnoredLibrarySpotifyIds(tx);
  const byTitle = Map.groupBy(catalog, ({ title }) => normalizeExactTitle(title));
  const matches = new Map<string, LikedAlbum[]>();
  for (const entry of cache.values()) {
    if (usedIds.has(entry.spotifyId) || ignoredIds.has(entry.spotifyId)) continue;
    const title = normalizeExactTitle(entry.title);
    if (!title) continue;
    const artist = likedAlbumCredits(entry);
    const edition = { ...entry, releaseYear: spotifyReleaseYear(entry.releaseDate) };
    const candidates = byTitle.get(title)?.filter((row) => sameAlbumCredits(artist, primaryCredits(credits.get(row.id) ?? [])) &&
      !conflictingEditionMetadata(edition, row));
    if (candidates?.length !== 1 || candidates[0].spotifyId) continue;
    const [{ id }] = candidates;
    const previous = matches.get(id) ?? [];
    previous.push(entry);
    matches.set(id, previous);
  }
  for (const row of catalog) {
    const candidates = matches.get(row.id);
    if (candidates?.length !== 1) continue;
    const [match] = candidates;
    try {
      await tx.transaction(async (savepoint) => {
        const [current] = await savepoint.select({
          spotifyId: albums.spotifyId, spotifyUrl: albums.spotifyUrl, lockedFields: albums.lockedFields,
          title: albums.title, releaseYear: albums.releaseYear, totalTracks: albums.totalTracks,
        }).from(albums).where(eq(albums.id, row.id)).for("update");
        if (!current || current.spotifyId || normalizeExactTitle(current.title) !== normalizeExactTitle(match.title) ||
            conflictingEditionMetadata(current, { ...match, releaseYear: spotifyReleaseYear(match.releaseDate) })) return;
        const currentCredits = await readCatalogCredits(savepoint, row.id);
        if (!sameAlbumCredits(likedAlbumCredits(match), primaryCredits(currentCredits.get(row.id) ?? []))) return;
        const spotifyUrl = current.spotifyUrl !== null || isProviderFieldLocked(current.lockedFields, "spotifyUrl") ? undefined : match.spotifyUrl;
        await savepoint.update(albums).set({ spotifyId: match.spotifyId, spotifyUrl, updatedAt: now }).where(eq(albums.id, row.id));
      });
    } catch (error) {
      const cause = error instanceof Error ? error.cause ?? error : error;
      if (!(cause && typeof cause === "object" && "code" in cause && cause.code === "23505")) throw error;
      // Another writer claimed this Spotify ID. Keep the rest of the sync.
    }
  }
}

function boundaryTrackKey({ track }: SavedTrack) {
  return track?.linked_from?.id || track?.id || JSON.stringify([track?.album?.id, track?.name, track?.artists]);
}

function needsFullReconciliation(items: SavedTrack[], previous: SyncState, total: number) {
  const cutoff = previous.lastAddedAt ? Date.parse(previous.lastAddedAt) : -Infinity;
  const remaining = new Map<string, number>();
  for (const key of previous.boundaryTracks ?? []) remaining.set(key, (remaining.get(key) ?? 0) + 1);
  let additions = 0;
  for (const item of items) {
    if (Date.parse(item.added_at) > cutoff) {
      additions++;
      continue;
    }
    const key = boundaryTrackKey(item);
    const count = remaining.get(key) ?? 0;
    if (count) remaining.set(key, count - 1);
    else additions++;
  }
  return additions !== total - previous.total || [...remaining.values()].some(Boolean);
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
    const total = firstPage.total;
    let page = firstPage;
    let offset = 0;
    let full = forceFull || !cached || !previous?.boundaryTracks ||
      !(Date.now() - Date.parse(previous.lastFullSyncAt) < fullSyncIntervalMs) || total < previous.total;
    const cutoff = !full && previous?.lastAddedAt ? Date.parse(previous.lastAddedAt) : -Infinity;

    const items: SavedTrack[] = [];
    for (;;) {
      const end = offset + page.items.length;
      if (page.offset !== offset || page.total !== total || end > total
        || (page.next ? end === offset || end === total : end !== total)) {
        throw new SpotifyError("Spotify saved tracks changed during pagination. Retry the sync.", 502);
      }
      const firstOlder = full ? -1 : page.items.findIndex(({ added_at }) => Date.parse(added_at) < cutoff);
      items.push(...(firstOlder < 0 ? page.items : page.items.slice(0, firstOlder)));
      if (!full && (firstOlder >= 0 || !page.next)) {
        if (!previous || !needsFullReconciliation(items, previous, total)) break;
        // Resume at the cutoff on the current page, then read the rest of the library.
        full = true;
        if (firstOlder >= 0) items.push(...page.items.slice(firstOlder));
      }
      if (!page.next) break;
      offset = end;
      page = await getPage(offset);
    }

    if (full && offset > 0) {
      const head = await getPage(0);
      if (head.offset !== 0 || head.total !== total || !head.next || head.items.length !== firstPage.items.length ||
          head.items.some(({ added_at, track }, index) => {
            const original = firstPage.items[index];
            return added_at !== original.added_at || track?.id !== original.track?.id ||
              track?.linked_from?.id !== original.track?.linked_from?.id || track?.album?.id !== original.track?.album?.id ||
              boundaryTrackKey(head.items[index]) !== boundaryTrackKey(original);
          })) {
        throw new SpotifyError("Spotify saved tracks changed during pagination. Retry the sync.", 502);
      }
    }

    const lastAddedAt = items[0]?.added_at ?? null;
    const boundaryTracks: string[] = [];
    const newest = lastAddedAt ? Date.parse(lastAddedAt) : -Infinity;
    const spotifyIds = new Set<string>();
    const scannedAlbums = new Map<string, LikedAlbum>();
    const artistIdsByNameAndTitle = new Map<string, Set<string | null>>();
    const titlesByArtistId = new Set<string>();
    for (const item of items) {
      const { added_at, track } = item;
      if (Date.parse(added_at) === newest) boundaryTracks.push(boundaryTrackKey(item));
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
          artistCredits: spotifyAlbumCredits(credits),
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
        if (artist.id) titlesByArtistId.add(JSON.stringify([artist.id, normalizeExactTitle(track.name)]));
        const key = trackKey(artist.name, track.name);
        const ids = artistIdsByNameAndTitle.get(key) ?? new Set<string | null>();
        ids.add(artist.id || null);
        artistIdsByNameAndTitle.set(key, ids);
      }
    }

    await lockSpotifyCatalog(tx);
    const now = new Date();
    const value: SyncState = { lastAddedAt, boundaryTracks, lastFullSyncAt: (full ? null : previous?.lastFullSyncAt) ?? now.toISOString(), total };
    const settings: (typeof appSettings.$inferInsert)[] = [{ key: likedTracksSyncKey, value, updatedAt: now }];
    if (full || scannedAlbums.size) {
      const cache = new Map(Object.entries(full ? {} : cached ?? {}));
      for (const [id, entry] of scannedAlbums) {
        entry.likedTracks = dedupeLikedTracks([...(cache.get(id)?.likedTracks ?? []), ...entry.likedTracks]);
        cache.set(id, entry);
      }
      settings.push({ key: likedAlbumsCacheKey, value: Object.fromEntries(cache), updatedAt: now });
      // Match the album editor's row lock order before updating any tracks.
      await backfillLikedAlbumIds(tx, cache, now);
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
          || (track.artistSpotifyId && titlesByArtistId.has(JSON.stringify([track.artistSpotifyId, normalizeExactTitle(track.title)])))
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

    await tx.insert(appSettings).values(settings).onConflictDoUpdate({
      target: appSettings.key, set: { value: sql`excluded.value`, updatedAt: now },
    });
    return { skipped: false, full, updated, total };
  });
}
