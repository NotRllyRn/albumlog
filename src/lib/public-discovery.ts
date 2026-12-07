import { and, asc, avg, count, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import { getDatabase } from "@/db";
import { albumArtists, albumGenres, albums, artists, genres } from "@/db/schema";
import {
  albumSummaryFields, publicAlbum, publicArtistFields, publicGenreFields, queuedAlbum, withAlbumTaxonomy,
} from "@/lib/public-albums";
import { popularityWeight } from "@/lib/popularity";
import { getSimilarAlbums, type SimilarityMode } from "@/lib/similarity";

const visibleQueue = and(publicAlbum, queuedAlbum);
const queueOrder = [sql`${albums.lastfmPlaycount} desc nulls last`, asc(albums.id)];
const popularityOrder = [sql`coalesce(${albums.lastfmPlaycount}, 0) desc`, asc(albums.id)];
const maxQueuePage = 10_000;
const maxQueuePageSize = 100;
const queuePageSize = 48;
const boundedInteger = (max: number) => z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(1).max(max));
const pageSizeInput = boundedInteger(maxQueuePageSize).optional();
export const listenToPaginationInput = z.object({
  page: boundedInteger(maxQueuePage).default(1),
  limit: pageSizeInput,
  pageSize: pageSizeInput,
}).transform(({ page, limit, pageSize }) => ({ page, limit: pageSize ?? limit ?? queuePageSize }));

export function getPublicArtists() {
  return getDatabase().db.select({
    ...publicArtistFields, albumCount: count(), avgRating: avg(albums.rating).mapWith(Number),
  }).from(artists).innerJoin(albumArtists, eq(albumArtists.artistId, artists.id))
    .innerJoin(albums, eq(albumArtists.albumId, albums.id)).where(publicAlbum)
    .groupBy(artists.id).orderBy(asc(artists.name), asc(artists.id));
}

export function getPublicGenres() {
  return getDatabase().db.select({
    ...publicGenreFields, albumCount: count(albums.id),
  }).from(genres).innerJoin(albumGenres, eq(albumGenres.genreId, genres.id))
    .innerJoin(albums, and(eq(albumGenres.albumId, albums.id), publicAlbum))
    .groupBy(genres.id).orderBy(asc(genres.name), asc(genres.id));
}

export function getListenTo() {
  const { db } = getDatabase();
  return db.transaction(async (tx) => withAlbumTaxonomy(tx,
    await tx.select(albumSummaryFields).from(albums).where(visibleQueue).orderBy(...queueOrder),
  ), { isolationLevel: "repeatable read", accessMode: "read only" });
}

export function getListenToPage(page = 1, limit = queuePageSize) {
  const safePage = Number.isFinite(page) ? Math.min(maxQueuePage, Math.max(1, Math.floor(page))) : 1;
  const safeLimit = Number.isFinite(limit) ? Math.min(maxQueuePageSize, Math.max(1, Math.floor(limit))) : queuePageSize;
  const offset = (safePage - 1) * safeLimit;
  const { db } = getDatabase();
  return db.transaction(async (tx) => {
    const [[{ total }], rows] = await Promise.all([
      tx.select({ total: count() }).from(albums).where(visibleQueue),
      tx.select(albumSummaryFields).from(albums).where(visibleQueue).orderBy(...queueOrder).limit(safeLimit).offset(offset),
    ]);
    return {
      albums: await withAlbumTaxonomy(tx, rows),
      total,
      page: safePage,
      limit: safeLimit,
      hasMore: safePage < maxQueuePage && offset + rows.length < total,
    };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

export async function getNearbyListenTo(albumId: string, mode: SimilarityMode) {
  const { db } = getDatabase();
  // The shared ranker has no status filter. Keep its ranked catalog before capping queue matches.
  const ranked = await getSimilarAlbums(db, albumId, { mode, limit: 2_147_483_647 });
  if (!ranked) return null;
  const queued = ranked.filter(({ status }) => status === "listen_to").slice(0, 100);
  if (!queued.length) return [];

  const similarities = new Map(queued.map(({ id, similarity }) => [id, similarity]));
  return db.transaction(async (tx) => {
    const rows = await tx.select(albumSummaryFields).from(albums)
      .where(and(visibleQueue, inArray(albums.id, [...similarities.keys()]))).orderBy(...queueOrder);
    const records = await withAlbumTaxonomy(tx, rows);
    return records.map((album) => ({ album, similarity: similarities.get(album.id)! }));
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

export const popularityFocusInput = z.string().regex(/^\d+(?:\.\d+)?$/).transform(Number)
  .pipe(z.number().min(0).max(100)).default(0);

export { popularityWeight };

export function getRandomListenTo(popularityFocus: number) {
  const { db } = getDatabase();
  return db.transaction(async (tx) => {
    const candidates = await tx.select({
      id: albums.id,
      rank: sql<number>`rank() over (order by coalesce(${albums.lastfmPlaycount}, 0) desc) - 1`.mapWith(Number),
    }).from(albums).where(visibleQueue).orderBy(...popularityOrder);
    const totalQueued = candidates.length;
    const weights = candidates.map(({ rank }) => popularityWeight(rank, totalQueued, popularityFocus));
    let draw = Math.random() * weights.reduce((sum, weight) => sum + weight, 0);
    const selected = candidates.find((_, rank) => (draw -= weights[rank]) < 0) ?? candidates.at(-1);
    const rows = selected ? await tx.select(albumSummaryFields).from(albums).where(eq(albums.id, selected.id)) : [];
    const [album] = await withAlbumTaxonomy(tx, rows);
    return { album: album ?? null, poolSize: totalQueued, totalQueued, popularityFocus };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}
