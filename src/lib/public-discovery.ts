import { and, asc, avg, count, eq, inArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";

import { getDatabase } from "@/db";
import { albumArtists, albumGenres, albums, artists, genres } from "@/db/schema";
import { getLinkedEditions } from "@/lib/duplicate-editions";
import type { Transaction } from "@/lib/enrichment/catalog";
import {
  albumSummaryFields, publicAlbum, publicArtistFields, publicGenreFields, queuedAlbum, withAlbumTaxonomy,
} from "@/lib/public-albums";
import { popularityWeight } from "@/lib/popularity";
import type { SimilarityMode } from "@/lib/similarity";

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
  return db.transaction(async (tx) => withQueueDetails(tx,
    await tx.select(albumSummaryFields).from(albums).where(visibleQueue).orderBy(...queueOrder),
  ), { isolationLevel: "repeatable read", accessMode: "read only" });
}

async function withQueueDetails<T extends { id: string }>(tx: Transaction, rows: T[]) {
  if (!rows.length) return [];
  const records = await withAlbumTaxonomy(tx, rows);
  const { byQueuedId } = await getLinkedEditions(tx);
  return records.map((album) => ({ ...album, loggedEdition: byQueuedId.get(album.id) ?? null }));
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
      albums: await withQueueDetails(tx, rows),
      total,
      page: safePage,
      limit: safeLimit,
      hasMore: safePage < maxQueuePage && offset + rows.length < total,
    };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

export async function getNearbyListenTo(albumId: string, mode: SimilarityMode) {
  const { db } = getDatabase();
  const source = alias(albums, "source_album");
  const models = mode === "hybrid" ? ["metadata", "effnet"] as const : [mode];
  const scores = sql.join(models.map((model) => sql`
    nullif(1 - (${albums[`${model}Vec`]} <=> ${source[`${model}Vec`]}), 'NaN'::double precision) as ${sql.identifier(model)}
  `), sql`, `);
  // Match the graph's hybrid weighting, falling back to the available model.
  const score = mode === "hybrid" ? sql`coalesce(scores.metadata * 0.20 + scores.effnet * 0.80, scores.metadata, scores.effnet)`
    : sql`scores.${sql.identifier(mode)}`;

  return db.transaction(async (tx) => {
    const { rows: ranked } = await tx.execute<{ id: string; similarity: number } | { id: null }>(sql`
      select nearest.id, nearest.similarity
      from ${albums} as source_album
      left join lateral (
        select ${albums.id} as id, ${score} as similarity
        from ${albums}
        cross join lateral (select ${scores} offset 0) as scores
        where ${visibleQueue} and ${albums.id} <> ${source.id} and ${score} is not null
        order by similarity desc, ${albums.id}
        limit 100
      ) as nearest on true
      where ${eq(source.id, albumId)} and ${eq(source.hidden, false)}
        and ${inArray(source.status, ["reviewed", "pending_review", "listen_to"])}
    `);
    if (!ranked.length) return null;
    const similarities = new Map(ranked.flatMap((match) => match.id ? [[match.id, match.similarity] as const] : []));
    if (!similarities.size) return [];

    const rows = await tx.select(albumSummaryFields).from(albums)
      .where(and(visibleQueue, inArray(albums.id, [...similarities.keys()]))).orderBy(...queueOrder);
    const records = await withQueueDetails(tx, rows);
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
    const [album] = await withQueueDetails(tx, rows);
    return { album: album ?? null, poolSize: totalQueued, totalQueued, popularityFocus };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}
