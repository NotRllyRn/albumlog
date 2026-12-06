import { and, asc, avg, count, eq, sql } from "drizzle-orm";
import { z } from "zod";

import { getDatabase } from "@/db";
import { albumArtists, albumGenres, albums, artists, genres } from "@/db/schema";
import {
  albumSummaryFields, publicAlbum, publicArtistFields, publicGenreFields, queuedAlbum, withAlbumTaxonomy,
} from "@/lib/public-albums";
import { popularityWeight } from "@/lib/popularity";

const visibleQueue = and(publicAlbum, queuedAlbum);
const queueOrder = [sql`${albums.lastfmPlaycount} desc nulls last`, asc(albums.id)];
const popularityOrder = [sql`coalesce(${albums.lastfmPlaycount}, 0) desc`, asc(albums.id)];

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

export function getListenToPage(page = 1, limit = 48) {
  const safePage = Math.max(1, Math.floor(page));
  const safeLimit = Math.min(100, Math.max(1, Math.floor(limit)));
  const offset = (safePage - 1) * safeLimit;
  const { db } = getDatabase();
  return db.transaction(async (tx) => {
    const [[{ total }], rows] = await Promise.all([
      tx.select({ total: count() }).from(albums).where(visibleQueue),
      tx.select(albumSummaryFields).from(albums).where(visibleQueue).orderBy(...queueOrder).limit(safeLimit).offset(offset),
    ]);
    return {
      albums: await withAlbumTaxonomy(tx, rows),
      total: Number(total ?? 0),
      page: safePage,
      limit: safeLimit,
    };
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
