import { and, asc, avg, count, eq, inArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";

import { getDatabase } from "@/db";
import { albumArtists, albumGenres, albums, artists, genres, tracks } from "@/db/schema";
import { getLinkedEditions } from "@/lib/duplicate-editions";
import type { Transaction } from "@/lib/enrichment/catalog";
import { popularityWeight } from "@/lib/popularity";
import {
  albumSummaryFields, publicAlbum, publicArtistFields, publicGenreFields, queuedAlbum, withAlbumTaxonomy,
} from "@/lib/public-albums";
import type { SimilarityMode } from "@/lib/similarity";

const visibleQueue = and(publicAlbum, queuedAlbum);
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

/**
 * Combined normalized popularity (0..1) for all visible queued albums:
 * - Album-level: 50/50 percentile blend of Last.fm (listeners + playcount) and Deezer (fans),
 *   gracefully falling back to whichever provider exists.
 * - Track-level: 60% median + 40% peak normalized track popularity (Deezer rank + Last.fm track listeners).
 * - Final score: 75% album-level + 25% track-level when both exist, else whichever exists.
 * - Track spread: (peak - min) normalized track popularity across albums with >=2 scored tracks.
 */
function scoredQueueCte() {
  return sql`
    with track_stats as (
      select
        t.album_id,
        percentile_cont(0.5) within group (order by tp.track_pop) as track_median,
        max(tp.track_pop) as track_peak,
        min(tp.track_pop) as track_min,
        count(tp.track_pop) as track_pop_count
      from ${tracks} t
      cross join lateral (
        select
          case
            when t.deezer_rank is not null and coalesce(t.lastfm_listeners, t.lastfm_playcount) is not null then
              0.5 * least(1.0, greatest(0.0, t.deezer_rank::double precision / 1000000.0))
              + 0.5 * least(1.0, ln(1.0 + greatest(0.0, coalesce(t.lastfm_listeners, t.lastfm_playcount)::double precision)) / 15.425)
            when t.deezer_rank is not null then
              least(1.0, greatest(0.0, t.deezer_rank::double precision / 1000000.0))
            when coalesce(t.lastfm_listeners, t.lastfm_playcount) is not null then
              least(1.0, ln(1.0 + greatest(0.0, coalesce(t.lastfm_listeners, t.lastfm_playcount)::double precision)) / 15.425)
            else null
          end as track_pop
      ) tp
      where tp.track_pop is not null
      group by t.album_id
    ),
    base as (
      select
        a.id,
        case
          when a.lastfm_listeners is not null and a.lastfm_playcount is not null then
            0.7 * ln(1.0 + greatest(0.0, a.lastfm_listeners::double precision))
            + 0.3 * ln(1.0 + greatest(0.0, a.lastfm_playcount::double precision))
          when a.lastfm_listeners is not null then
            ln(1.0 + greatest(0.0, a.lastfm_listeners::double precision))
          when a.lastfm_playcount is not null then
            ln(1.0 + greatest(0.0, a.lastfm_playcount::double precision))
          else null
        end as lastfm_raw,
        case
          when a.deezer_fans is not null then
            ln(1.0 + greatest(0.0, a.deezer_fans::double precision))
          else null
        end as deezer_raw,
        ts.track_median,
        ts.track_peak,
        case when ts.track_pop_count >= 2 then greatest(0.0, ts.track_peak - ts.track_min) else null end as track_spread
      from ${albums} a
      left join track_stats ts on ts.album_id = a.id
      where a.hidden = false and a.status = 'listen_to'
    ),
    pcts as (
      select
        id,
        case when lastfm_raw is not null then
          case when count(lastfm_raw) over () > 1
            then 0.05 + 0.95 * percent_rank() over (partition by (lastfm_raw is not null) order by lastfm_raw asc)
            else 1.0
          end
        else null end as lastfm_pct,
        case when deezer_raw is not null then
          case when count(deezer_raw) over () > 1
            then 0.05 + 0.95 * percent_rank() over (partition by (deezer_raw is not null) order by deezer_raw asc)
            else 1.0
          end
        else null end as deezer_pct,
        track_median,
        track_peak,
        track_spread
      from base
    ),
    scored as (
      select
        id,
        track_spread,
        case
          when album_pct is not null and track_pct is not null then 0.75 * album_pct + 0.25 * track_pct
          else coalesce(album_pct, track_pct)
        end as popularity_score
      from (
        select
          id,
          track_spread,
          case
            when lastfm_pct is not null and deezer_pct is not null then 0.5 * lastfm_pct + 0.5 * deezer_pct
            else coalesce(lastfm_pct, deezer_pct)
          end as album_pct,
          case
            when track_median is not null and track_peak is not null then 0.6 * track_median + 0.4 * track_peak
            else coalesce(track_median, track_peak)
          end as track_pct
        from pcts
      ) blended
    )
  `;
}

type RankedQueueRow = {
  id: string;
  popularity_score: number | null;
  track_spread: number | null;
};

async function loadScoredQueueAlbums(
  tx: Transaction,
  ranked: RankedQueueRow[],
) {
  if (!ranked.length) return [];
  const ids = ranked.map((row) => row.id);
  const rows = await tx.select(albumSummaryFields).from(albums).where(inArray(albums.id, ids));
  const detailed = await withQueueDetails(tx, rows);
  const byId = new Map(detailed.map((album) => [album.id, album]));
  return ranked.flatMap(({ id, popularity_score, track_spread }) => {
    const album = byId.get(id);
    return album ? [{
      ...album,
      popularityScore: popularity_score === null ? null : Number(popularity_score),
      trackSpread: track_spread === null ? null : Number(track_spread),
    }] : [];
  });
}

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
  return db.transaction(async (tx) => {
    const { rows: ranked } = await tx.execute<RankedQueueRow>(sql`
      ${scoredQueueCte()}
      select id, popularity_score, track_spread
      from scored
      order by popularity_score desc nulls last, id asc
    `);
    return loadScoredQueueAlbums(tx, ranked);
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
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
    const [[{ total }], { rows: ranked }] = await Promise.all([
      tx.select({ total: count() }).from(albums).where(visibleQueue),
      tx.execute<RankedQueueRow>(sql`
        ${scoredQueueCte()}
        select id, popularity_score, track_spread
        from scored
        order by popularity_score desc nulls last, id asc
        limit ${safeLimit} offset ${offset}
      `),
    ]);
    return {
      albums: await loadScoredQueueAlbums(tx, ranked),
      total,
      page: safePage,
      limit: safeLimit,
      hasMore: safePage < maxQueuePage && offset + ranked.length < total,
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

    const idList = sql.join([...similarities.keys()].map((id) => sql`${id}::uuid`), sql`, `);
    const { rows: scored } = await tx.execute<RankedQueueRow>(sql`
      ${scoredQueueCte()}
      select id, popularity_score, track_spread
      from scored
      where id in (${idList})
      order by popularity_score desc nulls last, id asc
    `);
    const records = await loadScoredQueueAlbums(tx, scored);
    return records.map((album) => ({ album, similarity: similarities.get(album.id)! }));
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

export const popularityFocusInput = z.string().regex(/^\d+(?:\.\d+)?$/).transform(Number)
  .pipe(z.number().min(0).max(100)).default(0);

export { popularityWeight };

export function getRandomListenTo(popularityFocus: number) {
  const { db } = getDatabase();
  return db.transaction(async (tx) => {
    const { rows: candidates } = await tx.execute<{
      id: string;
      rank: number;
      popularity_score: number | null;
      track_spread: number | null;
    }>(sql`
      ${scoredQueueCte()}
      select
        id,
        popularity_score,
        track_spread,
        (rank() over (order by coalesce(popularity_score, -1) desc) - 1)::integer as rank
      from scored
      order by coalesce(popularity_score, -1) desc, id asc
    `);
    const totalQueued = candidates.length;
    const weights = candidates.map(({ rank, track_spread }) =>
      popularityWeight(Number(rank), totalQueued, popularityFocus, track_spread === null ? null : Number(track_spread)),
    );
    let draw = Math.random() * weights.reduce((sum, weight) => sum + weight, 0);
    const selected = candidates.find((_, index) => (draw -= weights[index]) < 0) ?? candidates.at(-1);
    const [album] = selected ? await loadScoredQueueAlbums(tx, [selected]) : [];
    return { album: album ?? null, poolSize: totalQueued, totalQueued, popularityFocus };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}
