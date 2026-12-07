import { createHash } from "node:crypto";

import { and, eq } from "drizzle-orm";

import { albumArtists, albums, artists, externalDiscoveryCache } from "@/db/schema";
import { publicAlbum } from "@/lib/public-albums";

import { AlbumNotFound, albumCredits, primaryArtist, type Database } from "./catalog";
import { getSimilarArtists, getTopAlbums } from "./lastfm";
import { findArtistReleases } from "./musicbrainz";
import { identity, type DiscoveryRelease } from "./provider-utils";

type CachedRelease = typeof externalDiscoveryCache.$inferSelect;
type Provider = CachedRelease["provider"];
const cacheTtlMs = 7 * 24 * 60 * 60 * 1_000;
const inFlightByDb = new WeakMap<Database, Map<string, Promise<CachedRelease[]>>>();

function releaseKey(artist: string, title: string) {
  const normalized = (value: string) => identity(value) || value.trim().toLowerCase();
  return JSON.stringify([normalized(artist), normalized(title)]);
}

async function excludingLocal<T extends { artistName: string; title: string }>(
  db: Database, results: T[], mbidOf: (item: T) => unknown,
) {
  if (!results.length) return results;
  const local = await db.select({ title: albums.title, mbid: albums.mbid, artistName: artists.name })
    .from(albums).leftJoin(albumArtists, eq(albums.id, albumArtists.albumId))
    .leftJoin(artists, eq(albumArtists.artistId, artists.id));
  const ids = new Set(local.filter(({ mbid }) => mbid).map(({ mbid }) => mbid!.toLowerCase()));
  const names = new Set(local.map(({ title, artistName }) => releaseKey(artistName ?? "", title)));
  return results.filter((item) => {
    const mbid = mbidOf(item);
    return !(typeof mbid === "string" && ids.has(mbid.toLowerCase())) && !names.has(releaseKey(item.artistName, item.title));
  });
}

function withProvider(provider: Provider, candidates: DiscoveryRelease[]) {
  return candidates.map((item) => ({ ...item, provider }));
}

function sortResults(results: CachedRelease[]) {
  return results.sort((left, right) => (right.similarityScore ?? -1) - (left.similarityScore ?? -1) ||
    left.provider.localeCompare(right.provider) || left.title.localeCompare(right.title));
}

async function refreshDiscovery(db: Database, albumId: string): Promise<CachedRelease[]> {
  const [album] = await db.select({
    id: albums.id, title: albums.title, emptyDiscoveryFetchedAt: albums.emptyDiscoveryFetchedAt,
  }).from(albums)
    .where(and(eq(albums.id, albumId), publicAlbum));
  if (!album) throw new AlbumNotFound();

  if (album.emptyDiscoveryFetchedAt && Date.now() - album.emptyDiscoveryFetchedAt.getTime() < cacheTtlMs) return [];

  const cached = await db.select().from(externalDiscoveryCache)
    .where(eq(externalDiscoveryCache.sourceAlbumId, album.id));
  if (cached.length && cached.every(({ fetchedAt }) => Date.now() - fetchedAt.getTime() < cacheTtlMs)) {
    return excludingLocal(db, sortResults(cached), ({ metadata }) => metadata.mbid);
  }

  const artist = primaryArtist(await albumCredits(db, album.id));
  if (!artist) return [];
  let upstreamFailed = false;
  async function safely<T>(request: Promise<T[]>) {
    try {
      return await request;
    } catch {
      upstreamFailed = true;
      return [];
    }
  }

  const similarArtists = await safely(getSimilarArtists(artist.name));
  const related = similarArtists.filter(({ name }) => identity(name) !== identity(artist.name)).slice(0, 3);
  const [topAlbums, musicBrainzAlbums] = await Promise.all([
    Promise.all(related.map(async ({ name, similarityScore }) =>
      (await safely(getTopAlbums(name))).map((item) => ({ ...item, similarityScore })),
    )),
    Promise.all((related.length ? related.slice(0, 2) : [artist]).map(({ name }) =>
      safely(findArtistReleases(name)),
    )),
  ]);
  const all = await excludingLocal(db, [
    ...withProvider("lastfm", topAlbums.flat()),
    ...withProvider("musicbrainz", musicBrainzAlbums.flat()),
  ], ({ mbid }) => mbid);
  if (!all.length && upstreamFailed) {
    return excludingLocal(db, sortResults(cached), ({ metadata }) => metadata.mbid);
  }

  const seenNames = new Set<string>();
  const seenIds = new Set<string>();
  const fetchedAt = new Date();
  const rows = all.flatMap(({ title, artistName, mbid, coverUrl, externalUrl, similarityScore, provider }) => {
    const key = releaseKey(artistName, title);
    if (seenNames.has(key) || (mbid && seenIds.has(mbid))) return [];
    seenNames.add(key);
    if (mbid) seenIds.add(mbid);
    return [{
      sourceAlbumId: album.id, externalKey: mbid ?? createHash("sha256").update(key).digest("hex"),
      title, artistName, coverUrl, externalUrl, similarityScore, provider, metadata: mbid ? { mbid } : {}, fetchedAt,
    }];
  }).slice(0, 20);

  return db.transaction(async (tx) => {
    const [current] = await tx.select({ title: albums.title }).from(albums)
      .where(and(eq(albums.id, album.id), publicAlbum)).for("update");
    if (!current) throw new AlbumNotFound();
    if (current.title !== album.title || primaryArtist(await albumCredits(tx, album.id))?.name !== artist.name) return [];
    await tx.delete(externalDiscoveryCache).where(eq(externalDiscoveryCache.sourceAlbumId, album.id));
    await tx.update(albums).set({ emptyDiscoveryFetchedAt: rows.length ? null : fetchedAt }).where(eq(albums.id, album.id));
    return rows.length ? sortResults(await tx.insert(externalDiscoveryCache).values(rows).returning()) : [];
  });
}

export function fetchExternalDiscovery(db: Database, albumId: string) {
  albumId = albumId.toLowerCase();
  let inFlight = inFlightByDb.get(db);
  if (!inFlight) {
    inFlight = new Map();
    inFlightByDb.set(db, inFlight);
  }
  const pending = inFlight.get(albumId);
  if (pending) return pending;
  const active = inFlight;
  const refresh = refreshDiscovery(db, albumId).finally(() => active.delete(albumId));
  active.set(albumId, refresh);
  return refresh;
}
