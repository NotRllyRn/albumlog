import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";

import { and, asc, avg, count, desc, eq, inArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";

import { getDatabase } from "@/db";
import { albumArtists, albumGenres, albums, albumSimilarityEdges, appSettings, artists, genres, tracks } from "@/db/schema";
import {
  ARTIST_ATLAS_FORCES, assignDeduplicatedGenreCovers, atlasNodeRadius, atlasNodeScore,
  GENRE_ATLAS_FORCES, relaxAtlasOverlaps, type AtlasVariant,
} from "@/lib/atlas-layout";
import { ensureAtlasSprite } from "@/lib/atlas-sprite";
import { getLinkedEditions } from "@/lib/duplicate-editions";
import type { Transaction } from "@/lib/enrichment/catalog";
import { computeGraphLayout, hasGraphPosition, type GraphForces, type GraphPositions } from "@/lib/graph-layout";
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

export type AtlasCover = {
  slug: string;
  title: string;
  coverPath: string | null;
  coverUrl: string | null;
  rating: number | null;
};

export type AtlasEdge = {
  source: string;
  target: string;
  similarity: number;
  shared: number;
};

function publicAlbumAlias(aliasName: string) {
  const col = (name: string) => sql.raw(`${aliasName}.${name}`);
  return sql`(${col("hidden")} = false and ${col("status")} in ('reviewed', 'pending_review', 'listen_to'))`;
}

type StoredAtlasLayout = { revision: string; positions: GraphPositions };
const ATLAS_LAYOUT_VERSION = "v3";
const atlasMemoryCache = globalThis as typeof globalThis & {
  albumlogAtlasLayouts?: WeakMap<ReturnType<typeof getDatabase>["db"], Map<string, StoredAtlasLayout>>;
  albumlogAtlasInflight?: WeakMap<ReturnType<typeof getDatabase>["db"], Map<string, Promise<GraphPositions>>>;
  albumlogDiscoveryResponses?: WeakMap<ReturnType<typeof getDatabase>["db"], Map<string, { revision: string; value: unknown }>>;
  albumlogDiscoveryInflight?: WeakMap<ReturnType<typeof getDatabase>["db"], Map<string, Promise<unknown>>>;
};

type DiscoveryDb = ReturnType<typeof getDatabase>["db"];

async function readDiscoveryRevision(runner: Pick<DiscoveryDb, "execute">): Promise<string> {
  const { rows: [row] } = await runner.execute<{ rev: string }>(sql`
    select
      (select coalesce(md5(string_agg(id::text || ':' || xmin::text, ',' order by id)), '') from ${albums})
      || '|' || (select coalesce(md5(string_agg(id::text || ':' || xmin::text, ',' order by id)), '') from ${artists})
      || '|' || (select coalesce(md5(string_agg(id::text || ':' || xmin::text, ',' order by id)), '') from ${genres})
      || '|' || (select count(*)::text || ':' || coalesce(sum(hashtext(album_id::text || ':' || genre_id::text))::text, '0') from ${albumGenres})
      || '|' || (select count(*)::text || ':' || coalesce(sum(hashtext(album_id::text || ':' || artist_id::text))::text, '0') from ${albumArtists})
      || '|' || (select count(*)::text || ':' || coalesce(sum(hashtext(source_album_id::text || ':' || target_album_id::text || ':' || round((score * 1000)::numeric)::text))::text, '0') from ${albumSimilarityEdges} where mode = 'hybrid' and include_hidden = false)
      || '|' || coalesce((select value::text from ${appSettings} where key = 'album_similarity_generation_v2'), '')
      as rev
  `);
  return row?.rev ?? "";
}

async function cachedDiscoveryResponse<T>(
  db: DiscoveryDb,
  key: string,
  loader: () => Promise<{ revision: string; value: T }>,
): Promise<T> {
  const revision = await readDiscoveryRevision(db);
  const store = (atlasMemoryCache.albumlogDiscoveryResponses ??= new WeakMap()).get(db)
    ?? (() => {
      const m = new Map<string, { revision: string; value: unknown }>();
      atlasMemoryCache.albumlogDiscoveryResponses!.set(db, m);
      return m;
    })();
  const hit = store.get(key);
  if (hit && hit.revision === revision) {
    return hit.value as T;
  }

  const inflight = (atlasMemoryCache.albumlogDiscoveryInflight ??= new WeakMap()).get(db)
    ?? (() => {
      const m = new Map<string, Promise<unknown>>();
      atlasMemoryCache.albumlogDiscoveryInflight!.set(db, m);
      return m;
    })();
  const inflightKey = `${key}:${revision}`;
  const pending = inflight.get(inflightKey);
  if (pending) return pending as Promise<T>;

  const task = (async () => {
    const computed = await loader();
    // Store under the snapshot revision captured inside the loader's repeatable-read tx.
    store.set(key, { revision: computed.revision, value: computed.value });
    return computed.value;
  })();
  inflight.set(inflightKey, task);
  try {
    return await task;
  } finally {
    inflight.delete(inflightKey);
  }
}

function computeAtlasLayoutRevision(
  version: string,
  nodeIds: readonly string[],
  edges: readonly AtlasEdge[],
) {
  const hash = createHash("sha256");
  hash.update(version);
  hash.update("\n");
  for (const id of [...nodeIds].sort()) {
    hash.update(id);
    hash.update(",");
  }
  hash.update("\n");
  const sortedEdges = [...edges].sort(
    (a, b) => a.source.localeCompare(b.source) || a.target.localeCompare(b.target),
  );
  for (const e of sortedEdges) {
    hash.update(e.source);
    hash.update(":");
    hash.update(e.target);
    hash.update(":");
    hash.update(e.similarity.toFixed(4));
    hash.update(";");
  }
  return `${version}:${hash.digest("hex").slice(0, 24)}`;
}

async function resolveAtlasPositions(
  db: ReturnType<typeof getDatabase>["db"],
  layoutKey: string,
  revision: string,
  nodes: readonly { id: string; weight: number }[],
  edges: readonly AtlasEdge[],
  forces: GraphForces,
  variant: AtlasVariant,
): Promise<GraphPositions> {
  if (!nodes.length) return {};
  const nodeIds = nodes.map((n) => n.id);
  const memMap = (atlasMemoryCache.albumlogAtlasLayouts ??= new WeakMap()).get(db)
    ?? (() => {
      const m = new Map<string, StoredAtlasLayout>();
      atlasMemoryCache.albumlogAtlasLayouts!.set(db, m);
      return m;
    })();
  const cached = memMap.get(layoutKey);
  if (cached && cached.revision === revision && nodeIds.every((id) => {
    const pt = cached.positions[id];
    return Array.isArray(pt) && hasGraphPosition(pt[0], pt[1]);
  })) {
    return cached.positions;
  }

  const inflightMap = (atlasMemoryCache.albumlogAtlasInflight ??= new WeakMap()).get(db)
    ?? (() => {
      const m = new Map<string, Promise<GraphPositions>>();
      atlasMemoryCache.albumlogAtlasInflight!.set(db, m);
      return m;
    })();
  const inflightKey = `${layoutKey}:${revision}`;
  const existingPromise = inflightMap.get(inflightKey);
  if (existingPromise) return existingPromise;

  const task = (async () => {
    const [stored] = await db
      .select({ value: sql<StoredAtlasLayout>`${appSettings.value}` })
      .from(appSettings)
      .where(eq(appSettings.key, layoutKey));
    const storedPositions = stored?.value?.positions;
    if (
      storedPositions
      && stored.value.revision === revision
      && nodeIds.every((id) => {
        const pt = storedPositions[id];
        return Array.isArray(pt) && hasGraphPosition(pt[0], pt[1]);
      })
    ) {
      memMap.set(layoutKey, { revision, positions: storedPositions });
      return storedPositions;
    }

    const previousPositions = stored?.value?.revision?.startsWith(`${ATLAS_LAYOUT_VERSION}:`)
      ? storedPositions
      : undefined;
    const { positions: rawPositions } = await computeGraphLayout(
      nodeIds.map((id) => ({ id })),
      edges.map((e) => ({ source: e.source, target: e.target, similarity: e.similarity })),
      { previousPositions, forces, minSimilarity: 0, yieldControl: setImmediate },
    );

    // Relax overlaps in world space using each node's actual visual radius + breathing room.
    const degrees = new Map<string, number>();
    for (const e of edges) {
      degrees.set(e.source, (degrees.get(e.source) ?? 0) + 1);
      degrees.set(e.target, (degrees.get(e.target) ?? 0) + 1);
    }
    let maxScore = 1;
    for (const node of nodes) {
      const s = atlasNodeScore(node.weight, degrees.get(node.id) ?? 0, variant);
      if (s > maxScore) maxScore = s;
    }
    const radii = new Map<string, number>();
    for (const node of nodes) {
      radii.set(node.id, atlasNodeRadius(node.weight, maxScore, variant, degrees.get(node.id) ?? 0));
    }
    const positions = relaxAtlasOverlaps(
      nodeIds,
      rawPositions,
      radii,
      variant === "genre" ? 26 : 20,
      30,
    );

    const value: StoredAtlasLayout = { revision, positions };
    await db
      .insert(appSettings)
      .values({ key: layoutKey, value })
      .onConflictDoUpdate({
        target: appSettings.key,
        set: { value, updatedAt: new Date() },
      });
    memMap.set(layoutKey, value);
    return positions;
  })();

  inflightMap.set(inflightKey, task);
  try {
    return await task;
  } finally {
    inflightMap.delete(inflightKey);
  }
}

export async function getPublicGenresAtlas() {
  const { db } = getDatabase();
  return cachedDiscoveryResponse(db, "genres_atlas", () => computePublicGenresAtlas(db));
}

async function computePublicGenresAtlas(db: DiscoveryDb) {
  const aPublic = publicAlbumAlias("a");
  const { snapshotRevision, items, edges } = await db.transaction(async (tx) => {
    const snapshotRevision = await readDiscoveryRevision(tx);
    const genreRows = await tx.execute<{
      id: string;
      slug: string;
      name: string;
      color_token: string | null;
      album_count: number;
      reviewed_count: number;
      avg_rating: number | null;
    }>(sql`
      select
        g.id,
        g.slug,
        g.name,
        g.color_token,
        count(a.id)::int as album_count,
        count(*) filter (where a.status = 'reviewed')::int as reviewed_count,
        avg(a.rating)::double precision as avg_rating
      from ${genres} g
      join ${albumGenres} ag on ag.genre_id = g.id
      join ${albums} a on a.id = ag.album_id
      where ${aPublic}
      group by g.id
      order by album_count desc, g.name asc, g.id asc
    `);
    const coverRows = await tx.execute<{
      genre_id: string;
      slug: string;
      title: string;
      cover_path: string | null;
      cover_url: string | null;
      rating: number | null;
    }>(sql`
      select genre_id, slug, title, cover_path, cover_url, rating
      from (
        select
          ag.genre_id,
          a.slug,
          a.title,
          a.cover_path,
          a.cover_url,
          a.rating,
          row_number() over (
            partition by ag.genre_id
            order by (a.cover_path is not null or a.cover_url is not null) desc,
              (
                coalesce(ln(1.0 + greatest(0.0, a.lastfm_listeners::double precision)), 0.0) * 0.65
                + coalesce(ln(1.0 + greatest(0.0, a.deezer_fans::double precision)), 0.0) * 0.35
              ) desc,
              a.favorite desc,
              a.rating desc nulls last,
              a.listen_count desc,
              a.id asc
          ) as rn
        from ${albumGenres} ag
        join ${albums} a on a.id = ag.album_id
        where ${aPublic}
      ) ranked
      where rn <= 20
      order by genre_id, rn
    `);
    const edgeRows = await tx.execute<{
      source: string;
      target: string;
      shared: number;
      similarity: number;
    }>(sql`
      with pub_ag as (
        select ag.album_id, ag.genre_id
        from ${albumGenres} ag
        join ${albums} a on a.id = ag.album_id
        where ${aPublic}
      ),
      genre_counts as (
        select genre_id, count(*)::int as cnt
        from pub_ag
        group by genre_id
      ),
      pairs as (
        select
          g1.genre_id as source_id,
          g2.genre_id as target_id,
          count(*)::int as shared
        from pub_ag g1
        join pub_ag g2 on g1.album_id = g2.album_id and g1.genre_id < g2.genre_id
        group by g1.genre_id, g2.genre_id
      ),
      scored as (
        select
          p.source_id,
          p.target_id,
          p.shared,
          (p.shared::double precision / nullif(sqrt(c1.cnt::double precision * c2.cnt::double precision), 0)) as similarity
        from pairs p
        join genre_counts c1 on c1.genre_id = p.source_id
        join genre_counts c2 on c2.genre_id = p.target_id
      ),
      directed as (
        select source_id as a, target_id as b, shared, similarity from scored
        union all
        select target_id as a, source_id as b, shared, similarity from scored
      ),
      ranked as (
        select
          a, b, shared, similarity,
          row_number() over (partition by a order by similarity desc, shared desc, b asc) as rn
        from directed
        where similarity is not null
      )
      select
        least(a, b)::text as source,
        greatest(a, b)::text as target,
        max(shared)::int as shared,
        max(similarity)::double precision as similarity
      from ranked
      where (rn <= 3 and shared >= 2 and similarity >= 0.16) or rn = 1
      group by least(a, b), greatest(a, b)
      order by similarity desc, source asc, target asc
    `);

    const candidatesByGenre = new Map<string, AtlasCover[]>();
    for (const row of coverRows.rows) {
      const list = candidatesByGenre.get(row.genre_id) ?? [];
      list.push({
        slug: row.slug,
        title: row.title,
        coverPath: row.cover_path,
        coverUrl: row.cover_url,
        rating: row.rating,
      });
      candidatesByGenre.set(row.genre_id, list);
    }

    const baseItems = genreRows.rows.map((row) => ({
      id: row.id,
      slug: row.slug,
      name: row.name,
      colorToken: row.color_token,
      albumCount: Number(row.album_count),
      reviewedCount: Number(row.reviewed_count),
      avgRating: row.avg_rating === null ? null : Number(row.avg_rating),
    }));
    const coversByGenre = assignDeduplicatedGenreCovers(baseItems, candidatesByGenre);
    const items = baseItems.map((item) => ({
      ...item,
      covers: coversByGenre.get(item.id) ?? [],
    }));
    const validIds = new Set(items.map((item) => item.id));
    const edges: AtlasEdge[] = edgeRows.rows
      .filter((row) => validIds.has(row.source) && validIds.has(row.target))
      .map((row) => ({
        source: row.source,
        target: row.target,
        shared: Number(row.shared),
        similarity: Number(row.similarity),
      }));

    return { snapshotRevision, items, edges };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });

  const nodeIds = items.map((item) => item.id);
  const revision = computeAtlasLayoutRevision(ATLAS_LAYOUT_VERSION, nodeIds, edges);
  const [positions, builtSprite] = await Promise.all([
    resolveAtlasPositions(
      db,
      "genres_atlas_layout",
      revision,
      items.map((item) => ({ id: item.id, weight: item.albumCount })),
      edges,
      GENRE_ATLAS_FORCES,
      "genre",
    ),
    ensureAtlasSprite(
      "genres",
      items.map((item) => ({ id: item.id, mediaPath: item.covers[0]?.coverPath ?? null })),
      56,
    ),
  ]);

  return {
    revision: snapshotRevision,
    value: {
      genres: items.map((item) => {
        const [x, y] = positions[item.id] ?? [0, 0];
        return { ...item, x, y, spriteIndex: builtSprite.slots.get(item.id) ?? null };
      }),
      edges,
      sprite: builtSprite.sprite,
    },
  };
}

export async function getPublicGenreDetail(slug: string) {
  if (!slug || slug.includes("\0")) return null;
  const { db } = getDatabase();
  const aPublic = publicAlbumAlias("a");
  return db.transaction(async (tx) => {
    const [genreRow] = await tx
      .select({
        ...publicGenreFields,
        albumCount: count(albums.id),
        reviewedCount: sql<number>`count(*) filter (where ${albums.status} = 'reviewed')::int`,
        avgRating: avg(albums.rating).mapWith(Number),
      })
      .from(genres)
      .innerJoin(albumGenres, eq(albumGenres.genreId, genres.id))
      .innerJoin(albums, and(eq(albumGenres.albumId, albums.id), publicAlbum))
      .where(eq(genres.slug, slug))
      .groupBy(genres.id);

    if (!genreRow) return null;

    const topAlbums = await tx
      .select({
        id: albums.id,
        slug: albums.slug,
        title: albums.title,
        status: albums.status,
        rating: albums.rating,
        favorite: albums.favorite,
        releaseYear: albums.releaseYear,
        coverPath: albums.coverPath,
        coverUrl: albums.coverUrl,
      })
      .from(albumGenres)
      .innerJoin(albums, and(eq(albumGenres.albumId, albums.id), publicAlbum))
      .where(eq(albumGenres.genreId, genreRow.id))
      .orderBy(desc(albums.favorite), sql`${albums.rating} desc nulls last`, desc(albums.listenCount), asc(albums.title))
      .limit(12);
    const topArtists = await tx.execute<{
      id: string;
      slug: string;
      name: string;
      image_path: string | null;
      image_url: string | null;
      album_count: number;
      avg_rating: number | null;
    }>(sql`
      select
        ar.id,
        ar.slug,
        ar.name,
        ar.image_path,
        ar.image_url,
        count(distinct a.id)::int as album_count,
        avg(a.rating)::double precision as avg_rating
      from ${albumGenres} ag
      join ${albums} a on a.id = ag.album_id
      join ${albumArtists} aa on aa.album_id = a.id
      join ${artists} ar on ar.id = aa.artist_id
      where ag.genre_id = ${genreRow.id} and ${aPublic}
      group by ar.id
      order by album_count desc, avg_rating desc nulls last, ar.name asc
      limit 12
    `);
    const relatedRows = await tx.execute<{
      id: string;
      slug: string;
      name: string;
      color_token: string | null;
      album_count: number;
      shared: number;
      similarity: number;
    }>(sql`
      with target_albums as (
        select ag.album_id
        from ${albumGenres} ag
        join ${albums} a on a.id = ag.album_id
        where ag.genre_id = ${genreRow.id} and ${aPublic}
      ),
      other_counts as (
        select ag.genre_id, count(*)::int as cnt
        from ${albumGenres} ag
        join ${albums} a on a.id = ag.album_id
        where ${aPublic}
        group by ag.genre_id
      )
      select
        g.id,
        g.slug,
        g.name,
        g.color_token,
        oc.cnt as album_count,
        count(*)::int as shared,
        (count(*)::double precision / nullif(sqrt(${Number(genreRow.albumCount)}::double precision * oc.cnt::double precision), 0)) as similarity
      from target_albums ta
      join ${albumGenres} ag on ag.album_id = ta.album_id and ag.genre_id <> ${genreRow.id}
      join ${genres} g on g.id = ag.genre_id
      join other_counts oc on oc.genre_id = g.id
      group by g.id, oc.cnt
      order by similarity desc, shared desc, g.name asc
      limit 10
    `);

    const albumIds = topAlbums.map((a) => a.id);
    const credits = albumIds.length
      ? await tx
        .select({ albumId: albumArtists.albumId, name: artists.name })
        .from(albumArtists)
        .innerJoin(artists, eq(albumArtists.artistId, artists.id))
        .where(inArray(albumArtists.albumId, albumIds))
        .orderBy(asc(albumArtists.position), asc(artists.id))
      : [];
    const artistsByAlbum = Map.groupBy(credits, (c) => c.albumId);

    return {
      genre: {
        ...genreRow,
        albumCount: Number(genreRow.albumCount),
        reviewedCount: Number(genreRow.reviewedCount),
        avgRating: genreRow.avgRating === null || Number.isNaN(genreRow.avgRating) ? null : Number(genreRow.avgRating),
      },
      albums: topAlbums.map((album) => ({
        ...album,
        artistNames: artistsByAlbum.get(album.id)?.map((c) => c.name) ?? [],
      })),
      artists: topArtists.rows.map((row) => ({
        id: row.id,
        slug: row.slug,
        name: row.name,
        imagePath: row.image_path,
        imageUrl: row.image_url,
        albumCount: Number(row.album_count),
        avgRating: row.avg_rating === null ? null : Number(row.avg_rating),
      })),
      relatedGenres: relatedRows.rows.map((row) => ({
        id: row.id,
        slug: row.slug,
        name: row.name,
        colorToken: row.color_token,
        albumCount: Number(row.album_count),
        shared: Number(row.shared),
        similarity: Number(row.similarity),
      })),
    };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

export async function getPublicArtistsAtlas() {
  const { db } = getDatabase();
  return cachedDiscoveryResponse(db, "artists_atlas", () => computePublicArtistsAtlas(db));
}

async function computePublicArtistsAtlas(db: DiscoveryDb) {
  const aPublic = publicAlbumAlias("a");
  const a1Public = publicAlbumAlias("a1");
  const a2Public = publicAlbumAlias("a2");
  const { snapshotRevision, items, edges, allGenres } = await db.transaction(async (tx) => {
    const snapshotRevision = await readDiscoveryRevision(tx);
    const artistRows = await tx.execute<{
      id: string;
      slug: string;
      name: string;
      image_path: string | null;
      image_url: string | null;
      album_count: number;
      reviewed_count: number;
      avg_rating: number | null;
      earliest_year: number | null;
      latest_year: number | null;
      last_listened_at: string | null;
    }>(sql`
      select
        ar.id,
        ar.slug,
        ar.name,
        ar.image_path,
        ar.image_url,
        count(distinct a.id)::int as album_count,
        count(distinct a.id) filter (where a.status = 'reviewed')::int as reviewed_count,
        avg(a.rating)::double precision as avg_rating,
        min(a.release_year)::int as earliest_year,
        max(a.release_year)::int as latest_year,
        max(a.last_listened_at)::text as last_listened_at
      from ${artists} ar
      join ${albumArtists} aa on aa.artist_id = ar.id
      join ${albums} a on a.id = aa.album_id
      where ${aPublic}
      group by ar.id
      order by album_count desc, ar.name asc, ar.id asc
    `);
    const coverRows = await tx.execute<{
      artist_id: string;
      slug: string;
      title: string;
      cover_path: string | null;
      cover_url: string | null;
      rating: number | null;
    }>(sql`
      select artist_id, slug, title, cover_path, cover_url, rating
      from (
        select
          aa.artist_id,
          a.slug,
          a.title,
          a.cover_path,
          a.cover_url,
          a.rating,
          row_number() over (
            partition by aa.artist_id
            order by (a.cover_path is not null or a.cover_url is not null) desc,
              a.favorite desc,
              a.rating desc nulls last,
              a.release_year desc nulls last,
              a.id asc
          ) as rn
        from ${albumArtists} aa
        join ${albums} a on a.id = aa.album_id
        where ${aPublic}
      ) ranked
      where rn <= 3
      order by artist_id, rn
    `);
    const genreRows = await tx.execute<{
      artist_id: string;
      slug: string;
      name: string;
      color_token: string | null;
      rn: number;
    }>(sql`
      select
        aa.artist_id,
        g.slug,
        g.name,
        g.color_token,
        row_number() over (
          partition by aa.artist_id
          order by count(distinct a.id) desc, g.name asc, g.id asc
        )::int as rn
      from ${albumArtists} aa
      join ${albums} a on a.id = aa.album_id
      join ${albumGenres} ag on ag.album_id = a.id
      join ${genres} g on g.id = ag.genre_id
      where ${aPublic}
      group by aa.artist_id, g.id
      order by aa.artist_id, rn
    `);
    const edgeRows = await tx.execute<{
      source: string;
      target: string;
      shared: number;
      similarity: number;
    }>(sql`
      with pairs as (
        select
          least(aa1.artist_id, aa2.artist_id) as source_id,
          greatest(aa1.artist_id, aa2.artist_id) as target_id,
          count(*)::int as shared,
          avg(e.score)::double precision as similarity
        from ${albumSimilarityEdges} e
        join ${albums} a1 on a1.id = e.source_album_id and ${a1Public}
        join ${albums} a2 on a2.id = e.target_album_id and ${a2Public}
        join ${albumArtists} aa1 on aa1.album_id = a1.id
        join ${albumArtists} aa2 on aa2.album_id = a2.id
        where e.mode = 'hybrid'
          and e.include_hidden = false
          and e.rank <= 5
          and e.score >= 0.45
          and aa1.artist_id <> aa2.artist_id
        group by least(aa1.artist_id, aa2.artist_id), greatest(aa1.artist_id, aa2.artist_id)
      ),
      directed as (
        select source_id as a, target_id as b, shared, similarity from pairs
        union all
        select target_id as a, source_id as b, shared, similarity from pairs
      ),
      ranked as (
        select
          a, b, shared, similarity,
          row_number() over (partition by a order by similarity desc, shared desc, b asc) as rn
        from directed
      )
      select
        least(a, b)::text as source,
        greatest(a, b)::text as target,
        max(shared)::int as shared,
        max(similarity)::double precision as similarity
      from ranked
      where (rn <= 3 and similarity >= 0.73) or rn = 1
      group by least(a, b), greatest(a, b)
      order by similarity desc, source asc, target asc
    `);

    const coversByArtist = new Map<string, AtlasCover[]>();
    for (const row of coverRows.rows) {
      const list = coversByArtist.get(row.artist_id) ?? [];
      list.push({
        slug: row.slug,
        title: row.title,
        coverPath: row.cover_path,
        coverUrl: row.cover_url,
        rating: row.rating,
      });
      coversByArtist.set(row.artist_id, list);
    }

    const topGenresByArtist = new Map<string, { slug: string; name: string; colorToken: string | null }[]>();
    const allGenreSlugsByArtist = new Map<string, string[]>();
    const genreCounts = new Map<string, { slug: string; name: string; colorToken: string | null; artistCount: number }>();
    for (const row of genreRows.rows) {
      const slugs = allGenreSlugsByArtist.get(row.artist_id) ?? [];
      slugs.push(row.slug);
      allGenreSlugsByArtist.set(row.artist_id, slugs);
      if (Number(row.rn) <= 2) {
        const list = topGenresByArtist.get(row.artist_id) ?? [];
        list.push({ slug: row.slug, name: row.name, colorToken: row.color_token });
        topGenresByArtist.set(row.artist_id, list);
      }
      const entry = genreCounts.get(row.slug) ?? {
        slug: row.slug,
        name: row.name,
        colorToken: row.color_token,
        artistCount: 0,
      };
      entry.artistCount++;
      genreCounts.set(row.slug, entry);
    }

    const allGenres = [...genreCounts.values()].sort((a, b) => b.artistCount - a.artistCount || a.name.localeCompare(b.name));
    const items = artistRows.rows.map((row) => ({
      id: row.id,
      slug: row.slug,
      name: row.name,
      imagePath: row.image_path,
      imageUrl: row.image_url,
      albumCount: Number(row.album_count),
      reviewedCount: Number(row.reviewed_count),
      avgRating: row.avg_rating === null ? null : Number(row.avg_rating),
      earliestYear: row.earliest_year === null ? null : Number(row.earliest_year),
      latestYear: row.latest_year === null ? null : Number(row.latest_year),
      lastListenedAt: row.last_listened_at,
      covers: coversByArtist.get(row.id) ?? [],
      genres: topGenresByArtist.get(row.id) ?? [],
      genreSlugs: allGenreSlugsByArtist.get(row.id) ?? [],
    }));
    const validIds = new Set(items.map((item) => item.id));
    const edges: AtlasEdge[] = edgeRows.rows
      .filter((row) => validIds.has(row.source) && validIds.has(row.target))
      .map((row) => ({
        source: row.source,
        target: row.target,
        shared: Number(row.shared),
        similarity: Number(row.similarity),
      }));

    return { snapshotRevision, items, edges, allGenres };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });

  const nodeIds = items.map((item) => item.id);
  const revision = computeAtlasLayoutRevision(ATLAS_LAYOUT_VERSION, nodeIds, edges);
  const [positions, builtSprite] = await Promise.all([
    resolveAtlasPositions(
      db,
      "artists_atlas_layout",
      revision,
      items.map((item) => ({ id: item.id, weight: item.albumCount })),
      edges,
      ARTIST_ATLAS_FORCES,
      "artist",
    ),
    ensureAtlasSprite(
      "artists",
      items.map((item) => ({ id: item.id, mediaPath: item.imagePath ?? null })),
      48,
    ),
  ]);

  return {
    revision: snapshotRevision,
    value: {
      artists: items.map((item) => {
        const [x, y] = positions[item.id] ?? [0, 0];
        return { ...item, x, y, spriteIndex: builtSprite.slots.get(item.id) ?? null };
      }),
      edges,
      allGenres,
      sprite: builtSprite.sprite,
    },
  };
}

/**
 * Compact browse-only payload for /artists Shelf & List: skips graph edge SQL,
 * layout simulation, and sprite generation on initial page load, and deduplicates
 * genre metadata via integer indices into `allGenres`.
 */
export async function getPublicArtistsBrowse() {
  const { db } = getDatabase();
  return cachedDiscoveryResponse(db, "artists_browse", () => computePublicArtistsBrowse(db));
}

async function computePublicArtistsBrowse(db: DiscoveryDb) {
  const aPublic = publicAlbumAlias("a");
  return db.transaction(async (tx) => {
    const snapshotRevision = await readDiscoveryRevision(tx);
    const artistRows = await tx.execute<{
      id: string;
      slug: string;
      name: string;
      image_path: string | null;
      image_url: string | null;
      album_count: number;
      reviewed_count: number;
      avg_rating: number | null;
      earliest_year: number | null;
      latest_year: number | null;
      last_listened_at: string | null;
    }>(sql`
      select
        ar.id,
        ar.slug,
        ar.name,
        ar.image_path,
        ar.image_url,
        count(distinct a.id)::int as album_count,
        count(distinct a.id) filter (where a.status = 'reviewed')::int as reviewed_count,
        avg(a.rating)::double precision as avg_rating,
        min(a.release_year)::int as earliest_year,
        max(a.release_year)::int as latest_year,
        max(a.last_listened_at)::text as last_listened_at
      from ${artists} ar
      join ${albumArtists} aa on aa.artist_id = ar.id
      join ${albums} a on a.id = aa.album_id
      where ${aPublic}
      group by ar.id
      order by album_count desc, ar.name asc, ar.id asc
    `);
    const coverRows = await tx.execute<{
      artist_id: string;
      slug: string;
      title: string;
      cover_path: string | null;
      cover_url: string | null;
    }>(sql`
      select artist_id, slug, title, cover_path, cover_url
      from (
        select
          aa.artist_id,
          a.slug,
          a.title,
          a.cover_path,
          a.cover_url,
          row_number() over (
            partition by aa.artist_id
            order by (a.cover_path is not null or a.cover_url is not null) desc,
              a.favorite desc,
              a.rating desc nulls last,
              a.release_year desc nulls last,
              a.id asc
          ) as rn
        from ${albumArtists} aa
        join ${albums} a on a.id = aa.album_id
        where ${aPublic}
      ) ranked
      where rn <= 2
      order by artist_id, rn
    `);
    const genreRows = await tx.execute<{
      artist_id: string;
      slug: string;
      name: string;
      color_token: string | null;
      rn: number;
    }>(sql`
      select
        aa.artist_id,
        g.slug,
        g.name,
        g.color_token,
        row_number() over (
          partition by aa.artist_id
          order by count(distinct a.id) desc, g.name asc, g.id asc
        )::int as rn
      from ${albumArtists} aa
      join ${albums} a on a.id = aa.album_id
      join ${albumGenres} ag on ag.album_id = a.id
      join ${genres} g on g.id = ag.genre_id
      where ${aPublic}
      group by aa.artist_id, g.id
      order by aa.artist_id, rn
    `);

    const coversByArtist = new Map<string, { slug: string; title: string; coverPath: string | null; coverUrl: string | null }[]>();
    for (const row of coverRows.rows) {
      const list = coversByArtist.get(row.artist_id) ?? [];
      list.push({
        slug: row.slug,
        title: row.title,
        coverPath: row.cover_path,
        coverUrl: row.cover_url,
      });
      coversByArtist.set(row.artist_id, list);
    }

    const genreSlugsByArtist = new Map<string, string[]>();
    const genreCounts = new Map<string, { slug: string; name: string; colorToken: string | null; artistCount: number }>();
    for (const row of genreRows.rows) {
      const slugs = genreSlugsByArtist.get(row.artist_id) ?? [];
      slugs.push(row.slug);
      genreSlugsByArtist.set(row.artist_id, slugs);
      const entry = genreCounts.get(row.slug) ?? {
        slug: row.slug,
        name: row.name,
        colorToken: row.color_token,
        artistCount: 0,
      };
      entry.artistCount++;
      genreCounts.set(row.slug, entry);
    }

    const allGenres = [...genreCounts.values()].sort((a, b) => b.artistCount - a.artistCount || a.name.localeCompare(b.name));
    const genreIndexBySlug = new Map(allGenres.map((g, idx) => [g.slug, idx]));

    const items = artistRows.rows.map((row) => ({
      id: row.id,
      slug: row.slug,
      name: row.name,
      imagePath: row.image_path,
      imageUrl: row.image_url,
      albumCount: Number(row.album_count),
      reviewedCount: Number(row.reviewed_count),
      avgRating: row.avg_rating === null ? null : Math.round(Number(row.avg_rating) * 10) / 10,
      earliestYear: row.earliest_year === null ? null : Number(row.earliest_year),
      latestYear: row.latest_year === null ? null : Number(row.latest_year),
      lastListenedAt: row.last_listened_at,
      covers: coversByArtist.get(row.id) ?? [],
      genreIndices: (genreSlugsByArtist.get(row.id) ?? [])
        .map((s) => genreIndexBySlug.get(s))
        .filter((idx): idx is number => idx !== undefined),
    }));

    return { revision: snapshotRevision, value: { artists: items, allGenres } };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

/**
 * Compact on-demand geometry + sprite payload for the /artists Sonic Map view.
 * Uses integer node indices for edges instead of repeating UUID strings.
 */
export async function getPublicArtistsMap() {
  const { db } = getDatabase();
  return cachedDiscoveryResponse(db, "artists_map", async () => {
    const computed = await computePublicArtistsAtlas(db);
    const atlas = computed.value;
    const idToIndex = new Map(atlas.artists.map((a, i) => [a.id, i]));
    const nodes = atlas.artists.map((a) => ({
      id: a.id,
      x: Math.round(a.x * 10) / 10,
      y: Math.round(a.y * 10) / 10,
      spriteIndex: a.spriteIndex,
    }));
    const edges: [number, number, number, number][] = [];
    for (const e of atlas.edges) {
      const s = idToIndex.get(e.source);
      const t = idToIndex.get(e.target);
      if (s === undefined || t === undefined) continue;
      edges.push([s, t, Math.round(e.similarity * 1000) / 1000, e.shared]);
    }
    return { revision: computed.revision, value: { nodes, edges, sprite: atlas.sprite } };
  });
}

export async function getPublicArtistDetail(slug: string) {
  if (!slug || slug.includes("\0")) return null;
  const { db } = getDatabase();
  const aPublic = publicAlbumAlias("a");
  const a2Public = publicAlbumAlias("a2");
  return db.transaction(async (tx) => {
    const [artistRow] = await tx
      .select({
        ...publicArtistFields,
        albumCount: count(albums.id),
        reviewedCount: sql<number>`count(*) filter (where ${albums.status} = 'reviewed')::int`,
        avgRating: avg(albums.rating).mapWith(Number),
        earliestYear: sql<number | null>`min(${albums.releaseYear})::int`,
        latestYear: sql<number | null>`max(${albums.releaseYear})::int`,
      })
      .from(artists)
      .innerJoin(albumArtists, eq(albumArtists.artistId, artists.id))
      .innerJoin(albums, and(eq(albumArtists.albumId, albums.id), publicAlbum))
      .where(eq(artists.slug, slug))
      .groupBy(artists.id);

    if (!artistRow) return null;

    const discography = await tx
      .select({
        id: albums.id,
        slug: albums.slug,
        title: albums.title,
        status: albums.status,
        rating: albums.rating,
        favorite: albums.favorite,
        releaseType: albums.releaseType,
        releaseYear: albums.releaseYear,
        coverPath: albums.coverPath,
        coverUrl: albums.coverUrl,
        listenCount: albums.listenCount,
      })
      .from(albumArtists)
      .innerJoin(albums, and(eq(albumArtists.albumId, albums.id), publicAlbum))
      .where(eq(albumArtists.artistId, artistRow.id))
      .orderBy(sql`${albums.releaseYear} desc nulls last`, asc(albums.title));
    const artistGenres = await tx.execute<{
      id: string;
      slug: string;
      name: string;
      color_token: string | null;
      album_count: number;
    }>(sql`
      select g.id, g.slug, g.name, g.color_token, count(distinct a.id)::int as album_count
      from ${albumArtists} aa
      join ${albums} a on a.id = aa.album_id
      join ${albumGenres} ag on ag.album_id = a.id
      join ${genres} g on g.id = ag.genre_id
      where aa.artist_id = ${artistRow.id} and ${aPublic}
      group by g.id
      order by album_count desc, g.name asc
      limit 8
    `);
    const relatedRows = await tx.execute<{
      id: string;
      slug: string;
      name: string;
      image_path: string | null;
      image_url: string | null;
      album_count: number;
      similarity: number;
    }>(sql`
      with my_albums as (
        select aa.album_id
        from ${albumArtists} aa
        join ${albums} a on a.id = aa.album_id
        where aa.artist_id = ${artistRow.id} and ${aPublic}
      ),
      other_counts as (
        select aa.artist_id, count(distinct a.id)::int as cnt
        from ${albumArtists} aa
        join ${albums} a on a.id = aa.album_id
        where ${aPublic}
        group by aa.artist_id
      ),
      linked as (
        select e.target_album_id as other_album_id, e.score
        from my_albums ma
        join ${albumSimilarityEdges} e
          on e.source_album_id = ma.album_id
          and e.mode = 'hybrid'
          and e.include_hidden = false
          and e.rank <= 8
        union all
        select e.source_album_id as other_album_id, e.score
        from my_albums ma
        join ${albumSimilarityEdges} e
          on e.target_album_id = ma.album_id
          and e.mode = 'hybrid'
          and e.include_hidden = false
          and e.rank <= 8
      )
      select
        ar.id,
        ar.slug,
        ar.name,
        ar.image_path,
        ar.image_url,
        oc.cnt as album_count,
        max(l.score)::double precision as similarity
      from linked l
      join ${albums} a2 on a2.id = l.other_album_id and ${a2Public}
      join ${albumArtists} aa on aa.album_id = a2.id and aa.artist_id <> ${artistRow.id}
      join ${artists} ar on ar.id = aa.artist_id
      join other_counts oc on oc.artist_id = ar.id
      group by ar.id, oc.cnt
      order by similarity desc, oc.cnt desc, ar.name asc
      limit 10
    `);

    return {
      artist: {
        ...artistRow,
        albumCount: Number(artistRow.albumCount),
        reviewedCount: Number(artistRow.reviewedCount),
        avgRating: artistRow.avgRating === null || Number.isNaN(artistRow.avgRating) ? null : Number(artistRow.avgRating),
        earliestYear: artistRow.earliestYear === null ? null : Number(artistRow.earliestYear),
        latestYear: artistRow.latestYear === null ? null : Number(artistRow.latestYear),
      },
      albums: discography,
      genres: artistGenres.rows.map((row) => ({
        id: row.id,
        slug: row.slug,
        name: row.name,
        colorToken: row.color_token,
        albumCount: Number(row.album_count),
      })),
      relatedArtists: relatedRows.rows.map((row) => ({
        id: row.id,
        slug: row.slug,
        name: row.name,
        imagePath: row.image_path,
        imageUrl: row.image_url,
        albumCount: Number(row.album_count),
        similarity: Number(row.similarity),
      })),
    };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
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

export function getListenToPage(page = 1, limit = queuePageSize, q = "") {
  const safePage = Number.isFinite(page) ? Math.min(maxQueuePage, Math.max(1, Math.floor(page))) : 1;
  const safeLimit = Number.isFinite(limit) ? Math.min(maxQueuePageSize, Math.max(1, Math.floor(limit))) : queuePageSize;
  const offset = (safePage - 1) * safeLimit;
  const query = q.trim().slice(0, 120);
  const hasSearch = [...query].length >= 2;
  const term = hasSearch ? `%${query.replace(/[\\%_]/g, "\\$&")}%` : "";
  const searchCond = hasSearch
    ? sql`(a.title ilike ${term} or exists (
        select 1 from ${albumArtists} aa join ${artists} ar on ar.id = aa.artist_id
        where aa.album_id = a.id and ar.name ilike ${term}
      ))`
    : sql`true`;
  const { db } = getDatabase();
  return db.transaction(async (tx) => {
    const [{ total }] = hasSearch
      ? (await tx.execute<{ total: number }>(sql`
          select count(*)::int as total
          from ${albums} a
          where a.hidden = false and a.status = 'listen_to' and ${searchCond}
        `)).rows
      : await tx.select({ total: count() }).from(albums).where(visibleQueue);
    const { rows: ranked } = await tx.execute<RankedQueueRow>(sql`
      ${scoredQueueCte()}
      select s.id, s.popularity_score, s.track_spread
      from scored s
      join ${albums} a on a.id = s.id
      where ${searchCond}
      order by s.popularity_score desc nulls last, s.id asc
      limit ${safeLimit} offset ${offset}
    `);
    return {
      albums: await loadScoredQueueAlbums(tx, ranked),
      total: Number(total),
      page: safePage,
      limit: safeLimit,
      hasMore: safePage < maxQueuePage && offset + ranked.length < Number(total),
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
