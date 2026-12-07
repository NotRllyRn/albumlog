import { and, desc, eq, inArray, sql } from "drizzle-orm";

import { albumGenres, albums, genres, tracks } from "@/db/schema";
import { saveAlbumTracks } from "@/lib/admin-cms";
import { applyProviderUpdate, isProviderFieldLocked } from "@/lib/field-locks";
import { readImage, storeImage } from "@/lib/media";
import { updateAlbumMetadataVector } from "@/lib/metadata-vec";
import { getSpotifyClient, isSpotifyAlbumId, spotifyCatalogConfigured } from "@/lib/spotify";

import * as apple from "./apple-music";
import { canonicalizeGenre, getCanonicalGenreAllowlist, normalizeGenreKey } from "./canonical-genres";
import { AlbumNotFound, albumCredits, type Database, primaryArtist, type Transaction } from "./catalog";
import * as discogs from "./discogs";
import * as lastfm from "./lastfm";
import { fetchRemoteImage } from "./media-download";
import * as musicbrainz from "./musicbrainz";
import { httpsUrl, releaseDate as validReleaseDate, type WeightedTag } from "./provider-utils";

export { fetchExternalDiscovery } from "./discovery";

const albumFields = {
  id: albums.id,
  title: albums.title,
  lockedFields: albums.lockedFields,
  releaseDate: albums.releaseDate,
  releaseYear: albums.releaseYear,
  releaseType: albums.releaseType,
  explicit: albums.explicit,
  totalTracks: albums.totalTracks,
  lengthMs: albums.lengthMs,
  spotifyId: albums.spotifyId,
  spotifyUrl: albums.spotifyUrl,
  coverPath: albums.coverPath,
  coverUrl: albums.coverUrl,
  mbid: albums.mbid,
  lastfmUrl: albums.lastfmUrl,
  lastfmPlaycount: albums.lastfmPlaycount,
  discogsId: albums.discogsId,
  appleMusicId: albums.appleMusicId,
};

type Provider = "spotify" | "lastfm" | "musicbrainz" | "discogs" | "apple_music";
type Genre = WeightedTag & { source: Provider };

export const MAX_AUTO_GENRES = 5;
const audioGenreSource = "discogs_effnet";
const autoGenreSources = ["musicbrainz", "discogs", "lastfm", audioGenreSource];

function collectGenres(source: Provider, group: WeightedTag[] | undefined, allowlist: Map<string, string>) {
  const tags = new Map<string, Genre>();
  for (const { name: raw, weight } of [...(group ?? [])].sort((left, right) => right.weight - left.weight)) {
    const canonical = canonicalizeGenre(raw, allowlist);
    if (source === "lastfm" && !canonical) continue;
    const name = canonical ?? raw;
    const key = normalizeGenreKey(name);
    if (key && !tags.has(key)) tags.set(key, { name, weight, source });
  }
  return [...tags].sort(([left, a], [right, b]) =>
    b.weight - a.weight || (source === "discogs" ? 0 : left.localeCompare(right)));
}

function selectGenres(...tiers: [string, Genre][][]) {
  const selected = new Map<string, Genre>();
  for (const [key, tag] of tiers.flat()) {
    if (selected.size >= MAX_AUTO_GENRES) break;
    if (!selected.has(key)) selected.set(key, tag);
  }
  return [...selected];
}

async function resolveGenre(tx: Transaction, key: string, name: string) {
  const [existing] = await tx.select({ id: genres.id }).from(genres)
    .where(sql`lower(${genres.name}) = lower(${name})`).orderBy(genres.id).limit(1);
  if (existing) return existing;

  const baseSlug = key.replaceAll(" ", "-").slice(0, 230).replace(/-$/, "");
  for (let suffix = 1; ; suffix++) {
    const slug = suffix === 1 ? baseSlug : `${baseSlug}-${suffix}`;
    const [inserted] = await tx.insert(genres).values({ slug, name }).onConflictDoNothing()
      .returning({ id: genres.id });
    if (inserted) return inserted;
    const [match] = await tx.select({ id: genres.id, name: genres.name }).from(genres).where(eq(genres.slug, slug));
    if (match && normalizeGenreKey(match.name) === key) return match;
  }
}

async function saveGenres(tx: Transaction, albumId: string, tags: [string, Genre][]) {
  const links: (typeof albumGenres.$inferInsert)[] = [];
  for (const [key, { name, weight, source }] of tags) {
    const genre = await resolveGenre(tx, key, name);
    if (!links.some(({ genreId }) => genreId === genre.id)) {
      links.push({ albumId, genreId: genre.id, weight, source });
    }
  }

  const selected = new Set(links.map(({ genreId }) => genreId));
  const existing = await tx.select().from(albumGenres)
    .where(and(eq(albumGenres.albumId, albumId), inArray(albumGenres.source, autoGenreSources)))
    .orderBy(desc(albumGenres.weight), albumGenres.genreId);
  const retained = (links.length
    ? existing.filter(({ genreId, source }) => source === audioGenreSource && !selected.has(genreId))
    : existing).slice(0, MAX_AUTO_GENRES - links.length);
  for (const { genreId } of retained) selected.add(genreId);
  const staleIds = existing.filter(({ genreId }) => !selected.has(genreId)).map(({ genreId }) => genreId);
  if (staleIds.length) {
    await tx.delete(albumGenres).where(and(eq(albumGenres.albumId, albumId), inArray(albumGenres.genreId, staleIds)));
  }
  if (links.length) {
    await tx.insert(albumGenres).values(links).onConflictDoUpdate({
      target: [albumGenres.albumId, albumGenres.genreId],
      set: { weight: sql`excluded.weight`, source: sql`excluded.source` },
      setWhere: inArray(albumGenres.source, autoGenreSources),
    });
  }
  return links.length > 0 || staleIds.length > 0;
}

export async function enrichAlbum(db: Database, albumId: string, options: { includeFallbacks?: boolean; retrySpotifyFailures?: boolean } = {}) {
  const [album] = await db.select(albumFields).from(albums).where(eq(albums.id, albumId));
  if (!album) throw new AlbumNotFound();

  const [credits, allowlist] = await Promise.all([
    albumCredits(db, album.id),
    getCanonicalGenreAllowlist(db),
  ]);
  const artist = primaryArtist(credits);
  const providersUsed = new Set<Provider>();
  const warnings: string[] = [];
  async function lookup<T>(provider: Provider, fetch: () => Promise<T | null>) {
    try {
      const data = await fetch();
      if (data) providersUsed.add(provider);
      return data;
    } catch {
      warnings.push(`${provider} metadata request failed.`);
      return null;
    }
  }

  async function lookupMusicBrainz() {
    if (album.mbid) return lookup("musicbrainz", () => musicbrainz.getReleaseGroup(album.mbid!));
    if (!artist) return null;
    const match = await lookup("musicbrainz", () => musicbrainz.searchReleaseGroup(artist.name, album.title));
    if (!match) return null;
    const details = await lookup("musicbrainz", () => musicbrainz.getReleaseGroup(match.mbid));
    return { ...match, genres: details?.genres ?? [] };
  }

  let spotifyError: unknown;
  const [lastfmInfo, musicBrainzInfo, spotifyAlbum] = await Promise.all([
    artist ? lookup("lastfm", () => lastfm.getAlbumInfo(artist.name, album.title, allowlist)) : null,
    lookupMusicBrainz(),
    isSpotifyAlbumId(album.spotifyId) && await spotifyCatalogConfigured(db) ? lookup("spotify", async () => {
      try {
        return await getSpotifyClient().getAlbum(album.spotifyId!);
      } catch (error) {
        spotifyError = error;
        throw error;
      }
    }) : null,
  ]);
  if (!artist) warnings.push("Album has no linked artist.");
  const spotifyDate = validReleaseDate(spotifyAlbum?.release_date);
  const spotifyCover = httpsUrl(spotifyAlbum?.images[0]?.url);

  const musicBrainzGenres = collectGenres("musicbrainz", musicBrainzInfo?.genres, allowlist);
  const needsGenres = !isProviderFieldLocked(album.lockedFields, "genres") && musicBrainzGenres.length < MAX_AUTO_GENRES;
  const coverUnlocked = !isProviderFieldLocked(album.lockedFields, "coverPath");
  const localCover = coverUnlocked && album.coverPath && (!spotifyCover || spotifyCover === album.coverUrl)
    ? await readImage(album.coverPath) : null;
  const coverCandidates = new Set<string>();
  let cover: { bytes: Buffer; url: string } | undefined;
  async function tryCover(url: string | undefined) {
    if (!url || !coverUnlocked || localCover || cover || coverCandidates.has(url)) return;
    coverCandidates.add(url);
    try {
      cover = { bytes: await fetchRemoteImage(url), url };
    } catch {
      if (!warnings.includes("Artwork could not be downloaded.")) warnings.push("Artwork could not be downloaded.");
    }
  }

  await tryCover(spotifyCover ?? httpsUrl(album.coverUrl));
  await tryCover(lastfmInfo?.coverUrl);
  const needsFallbacks = options.includeFallbacks ||
    (coverUnlocked && !localCover && !cover) ||
    (!isProviderFieldLocked(album.lockedFields, "releaseDate") && !album.releaseDate && !musicBrainzInfo?.releaseDate && !spotifyDate);
  const [discogsInfo, appleInfo] = await Promise.all([
    artist && (needsFallbacks || needsGenres) ? lookup("discogs", () => discogs.searchRelease(artist.name, album.title)) : null,
    artist && needsFallbacks ? lookup("apple_music", () => apple.searchRelease(artist.name, album.title)) : null,
  ]);
  await tryCover(appleInfo?.coverUrl);
  await tryCover(discogsInfo?.coverUrl);

  const fallbackDate = appleInfo?.releaseDate ??
    (discogsInfo?.releaseYear ? String(discogsInfo.releaseYear).padStart(4, "0") : undefined);
  const discogsGenres = collectGenres("discogs", discogsInfo?.tags, allowlist);
  const tags = selectGenres(musicBrainzGenres, discogsGenres, collectGenres("lastfm", lastfmInfo?.tags, allowlist));

  // Recheck identity and locks under the same row lock used by CMS edits, after network I/O.
  const result = await db.transaction(async (tx) => {
    const [current] = await tx.select(albumFields).from(albums).where(eq(albums.id, album.id)).for("update");
    if (!current) throw new AlbumNotFound();
    const currentCredits = await albumCredits(tx, album.id);
    const result = { appliedFields: [] as string[], skippedLockedFields: [] as string[], providersUsed: [...providersUsed].sort(), warnings };
    if (current.title !== album.title || JSON.stringify(currentCredits) !== JSON.stringify(credits)) {
      warnings.push("Album title or artist credits changed during enrichment. Retry the refresh.");
      return result;
    }

    if (current.mbid !== album.mbid || current.spotifyId !== album.spotifyId) {
      warnings.push("Album provider IDs changed during enrichment. Retry the refresh.");
      return result;
    }

    const tracklist = await tx.select().from(tracks).where(eq(tracks.albumId, album.id));
    const spotifyTracks = spotifyAlbum?.tracks.length ? spotifyAlbum.tracks.map((track) => ({
      title: track.name,
      discNumber: track.disc_number,
      trackNumber: track.track_number,
      durationMs: track.duration_ms,
      explicit: track.explicit,
      spotifyId: track.linked_from?.id ?? track.id,
      previewUrl: httpsUrl(track.preview_url) ?? null,
    })) : undefined;
    const releaseDate = musicBrainzInfo?.releaseDate ?? spotifyDate ?? (current.releaseDate ? undefined : fallbackDate);
    const releaseYear = musicBrainzInfo?.releaseYear ?? (releaseDate ? Number(releaseDate.slice(0, 4)) : undefined);
    const unchangedCover = current.coverPath === album.coverPath && current.coverUrl === album.coverUrl;
    const coverUrl = unchangedCover && !localCover
      ? cover?.url ?? spotifyCover ?? (isProviderFieldLocked(current.lockedFields, "coverUrl")
        ? lastfmInfo?.coverUrl ?? appleInfo?.coverUrl ?? discogsInfo?.coverUrl : undefined)
      : undefined;
    const edits = applyProviderUpdate({ ...current, genres: tags, tracks: tracklist }, {
      releaseType: musicBrainzInfo?.releaseType ?? spotifyAlbum?.album_type,
      releaseDate, releaseYear, coverUrl,
      genres: tags.length ? tags : undefined,
      tracks: spotifyTracks,
      totalTracks: spotifyAlbum?.total_tracks,
      explicit: spotifyTracks?.some((track) => track.explicit),
      lengthMs: spotifyTracks?.reduce((sum, track) => sum + track.durationMs, 0),
      spotifyUrl: httpsUrl(spotifyAlbum?.external_urls?.spotify),
      lastfmUrl: lastfmInfo?.lastfmUrl,
      mbid: musicBrainzInfo?.mbid,
      discogsId: discogsInfo?.discogsId,
      appleMusicId: appleInfo?.appleMusicId,
    }, current.lockedFields);
    result.skippedLockedFields.push(...edits.skippedLockedFields);

    const { updated } = edits;
    const changes: Partial<typeof albums.$inferInsert> = {};
    for (const field of [
      "releaseDate", "releaseYear", "releaseType", "coverUrl", "spotifyUrl", "lastfmUrl", "mbid",
      "discogsId", "appleMusicId", "totalTracks", "explicit", "lengthMs",
    ] as const) {
      if (updated[field] !== current[field]) {
        Object.assign(changes, { [field]: updated[field] });
        result.appliedFields.push(field);
      }
    }

    const playcount = lastfmInfo?.lastfmPlaycount;
    if (playcount !== undefined) {
      if (current.lockedFields.lastfmPlaycount === true) result.skippedLockedFields.push("lastfmPlaycount");
      else if (playcount !== current.lastfmPlaycount) {
        changes.lastfmPlaycount = playcount;
        result.appliedFields.push("lastfmPlaycount");
      }
    }

    if (changes.coverUrl && current.coverPath) changes.coverPath = null;
    if (cover && unchangedCover) {
      if (isProviderFieldLocked(current.lockedFields, "coverPath")) result.skippedLockedFields.push("coverPath");
      else {
        const stored = await storeImage(cover.bytes);
        if (stored) {
          changes.coverPath = stored.path;
          result.appliedFields.push("coverPath");
        }
      }
    }

    if (!isProviderFieldLocked(current.lockedFields, "genres") && await saveGenres(tx, current.id, tags)) {
      result.appliedFields.push("genres");
    }
    if (edits.appliedFields.includes("tracks")) {
      await saveAlbumTracks(tx, current.id, updated.tracks);
      result.appliedFields.push("tracks");
    }
    if (result.appliedFields.length) {
      await tx.update(albums).set({ ...changes, updatedAt: new Date() })
        .where(eq(albums.id, current.id));
    }

    await updateAlbumMetadataVector(tx, album.id);
    return result;
  });
  if (spotifyError && options.retrySpotifyFailures) throw spotifyError;
  return result;
}
