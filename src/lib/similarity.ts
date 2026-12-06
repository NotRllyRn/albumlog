import { and, asc, desc, eq, gte, inArray, isNotNull, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import type { getDatabase } from "@/db";
import { albumArtists, albumGenres, albums, albumSimilarityCoverage, albumSimilarityEdges, appSettings, artists, genres } from "@/db/schema";

import { computeMetadataVector } from "./metadata-vec";

const models = ["metadata", "effnet", "clap"] as const;
export const similarityModes = ["hybrid", ...models] as const;
export type SimilarityMode = typeof similarityModes[number];

type Database = ReturnType<typeof getDatabase>["db"];
type Scores = Record<SimilarityMode, number | null>;
const graphGenerationKey = "album_similarity_generation_v2";
type AlbumSummary = Pick<typeof albums.$inferSelect, "id" | "slug" | "title" | "status" | "coverPath" | "coverUrl">;
type Match = { similarity: number; scores: Scores };
type SimilarAlbum = Match & AlbumSummary;
type GraphEdge = Match & { source: string; target: string };

const hybridWeights = [["metadata", 0.20], ["effnet", 0.80]] as const;
const source = alias(albums, "source_album");
const candidate = alias(albums, "candidate");

function publicAlbums(table: typeof albums | typeof source | typeof candidate, includeHidden: boolean) {
  return and(inArray(table.status, ["reviewed", "pending_review", "listen_to"]),
    includeHidden ? undefined : eq(table.hidden, false));
}

function albumSummary(table: typeof albums | typeof source) {
  return {
    id: table.id,
    slug: table.slug,
    title: table.title,
    status: table.status,
    coverPath: table.coverPath,
    coverUrl: table.coverUrl,
  };
}

function summaryColumns(table: typeof albums | typeof source) {
  return sql.join(Object.entries(albumSummary(table)).map(([key, column]) =>
    sql`${column} as ${sql.identifier(key)}`), sql`, `);
}

function cosineSimilarity(left: SQLWrapper, right: SQLWrapper | number[]) {
  const vector = Array.isArray(right) ? sql`${JSON.stringify(right)}::vector` : right;
  // pgvector returns NaN for zero vectors, which PostgreSQL sorts above finite scores.
  return sql<number | null>`nullif(1 - (${left} <=> ${vector}), 'NaN'::double precision)`;
}

const perModelScores = sql.join(models.map((model) => sql`
  ${cosineSimilarity(candidate[`${model}Vec`], source[`${model}Vec`])} as ${sql.identifier(model)}
`), sql`, `);

const weightedSum = sql.join(hybridWeights.map(([model, weight]) =>
  sql`coalesce(model_scores.${sql.identifier(model)}, 0) * ${weight}`), sql` + `);
const weightSum = sql.join(hybridWeights.map(([model, weight]) => sql`
  case when model_scores.${sql.identifier(model)} is not null then ${weight}::double precision else 0 end
`), sql` + `);
function scoresJson(row: string) {
  const columns = sql.join(similarityModes.map((mode) =>
    sql`${mode}::text, ${sql.identifier(row)}.${sql.identifier(mode)}`), sql`, `);
  return sql`jsonb_build_object(${columns})`;
}

function rankedMatches({ mode, limit, filter }: {
  mode: SimilarityMode;
  limit: number;
  filter?: SQL;
}) {
  const score = mode === "hybrid" ? sql`blend.hybrid` : sql`model_scores.${sql.identifier(mode)}`;
  const available = sql`${score} is not null`;
  // Keep PostgreSQL from expanding the cosine expressions at every reference in the blend.
  return sql`
    select ranked.id, ranked.similarity, ${scoresJson("ranked")} as scores
    from (
      select ${candidate.id} as id, ${score} as similarity, model_scores.*, blend.hybrid
      from ${albums} as candidate
      cross join lateral (select ${perModelScores} offset 0) as model_scores
      cross join lateral (select (${weightedSum}) / nullif(${weightSum}, 0) as hybrid) as blend
      where ${and(sql`${candidate.id} <> ${source.id}`, filter, available)}
      order by ${score} desc, ${candidate.id}
      limit ${limit}
    ) as ranked
  `;
}

export async function getSimilarAlbums(
  db: Database,
  albumId: string,
  { mode = "hybrid", limit = 10, includeHidden = false }: {
    mode?: SimilarityMode;
    limit?: number;
    includeHidden?: boolean;
  } = {},
) {
  const nearest = rankedMatches({ mode, limit, filter: publicAlbums(candidate, includeHidden) });
  const { rows } = await db.execute<SimilarAlbum | { id: null }>(sql`
    select ${summaryColumns(albums)}, nearest.similarity, nearest.scores
    from ${albums} as source_album
    left join lateral (${nearest}) as nearest on true
    left join ${albums} on ${albums.id} = nearest.id
    where ${eq(source.id, albumId)} and ${publicAlbums(source, includeHidden)}
    order by nearest.similarity desc nulls last, nearest.id
  `);
  return rows.length ? rows.filter((row): row is SimilarAlbum => row.id !== null) : null;
}

export async function refreshAlbumSimilarityGraph(db: Database) {
  await db.transaction(async (tx) => {
    const lock = await tx.execute<{ acquired: boolean }>(sql`select pg_try_advisory_xact_lock(781935501, 2) as acquired`);
    if (!lock.rows[0]?.acquired) return;
    const dirty = await tx.select({ key: appSettings.key, value: appSettings.value }).from(appSettings)
      .where(sql`starts_with(${appSettings.key}, 'album_similarity_dirty:')`);
    if (!dirty.length) {
      // Rebuild older graph generations even if no album has changed.
      const [generation] = await tx.select({ key: appSettings.key }).from(appSettings)
        .where(eq(appSettings.key, graphGenerationKey));
      if (generation) return;
    }

    // Materialize the vectors once to avoid repeated TOAST reads for the all-pairs refresh.
    const vectors = sql.join(models.map((model) => {
      const column = albums[`${model}Vec`];
      return sql`subvector(${column}, 1, vector_dims(${column})) as ${sql.identifier(column.name)}`;
    }), sql`, `);
    const modeValues = sql.join(similarityModes.map((mode) => sql`(${mode}::text)`), sql`, `);
    const score = sql`case modes.mode ${sql.join(similarityModes.map((mode) =>
      sql`when ${mode} then matched.${sql.identifier(mode)}`), sql` `)} end`;
    const coverage = sql.join(models.map((model, index) =>
      sql`(case when vector_norm(${albums[`${model}Vec`]}) > 0 then ${1 << index} else 0 end)`), sql` + `);

    // Keep a few thousand materialized vector rows in memory during the background refresh.
    await tx.execute(sql`set local work_mem = '64MB'`);
    await tx.delete(albumSimilarityEdges);
    await tx.execute(sql`
      insert into ${albumSimilarityEdges} (source_album_id, target_album_id, mode, include_hidden, rank, score, scores)
      with catalog as materialized (
        select ${albums.id}, ${albums.hidden}, ${vectors}
        from ${albums}
        where ${publicAlbums(albums, true)} and
          (${albums.metadataVec} is not null or ${albums.effnetVec} is not null or
            ${albums.clapVec} is not null)
      )
      select ${source.id}, nearest.id, nearest.mode, nearest.include_hidden, nearest.rank, nearest.score, nearest.scores
      from catalog as source_album
      cross join lateral (
        with matched as materialized (
          select ${candidate.id}, ${candidate.hidden}, model_scores.*,
            (${weightedSum}) / nullif(${weightSum}, 0) as hybrid
          from catalog as candidate
          cross join lateral (select ${perModelScores} offset 0) as model_scores
          where ${candidate.id} <> ${source.id}
        )
        select top.id, modes.mode, scope.include_hidden,
          row_number() over (partition by modes.mode, scope.include_hidden order by top.score desc, top.id) as rank,
          top.score, ${scoresJson("top")} as scores
        from (values (false), (true)) as scope(include_hidden)
        cross join (values ${modeValues}) as modes(mode)
        cross join lateral (
          select matched.*, ${score} as score
          from matched
          where (scope.include_hidden or not matched.hidden) and ${score} is not null
          order by score desc, matched.id
          limit 20
        ) as top
        where scope.include_hidden or not ${source.hidden}
      ) as nearest
    `);
    await tx.delete(albumSimilarityCoverage);
    await tx.execute(sql`
      insert into ${albumSimilarityCoverage} (album_id, models)
      select ${albums.id}, ${coverage} from ${albums} where ${publicAlbums(albums, true)}
    `);
    await tx.insert(appSettings).values({ key: graphGenerationKey, value: sql`to_jsonb(gen_random_uuid())` })
      .onConflictDoUpdate({ target: appSettings.key, set: { value: sql`excluded.value`, updatedAt: new Date() } });
    // Keep changes that landed after this refresh started queued for the next run.
    if (dirty.length) await tx.execute(sql`
      delete from ${appSettings}
      using jsonb_to_recordset(${JSON.stringify(dirty)}::jsonb) as observed(key text, value jsonb)
      where ${appSettings.key} = observed.key and ${appSettings.value} = observed.value
    `);
  });
}

type GraphOptions = { mode?: SimilarityMode; k?: number; minSimilarity?: number; includeHidden?: boolean };

export async function getAlbumGraphData(
  db: Database,
  { mode = "hybrid", k = 3, minSimilarity = 0.2, includeHidden = false }: GraphOptions = {},
) {
  const [catalog, cachedEdges] = await db.transaction(async (tx) => {
    const catalog = await tx.select({ ...albumSummary(albums), coverage: albumSimilarityCoverage.models })
      .from(albums).leftJoin(albumSimilarityCoverage, eq(albums.id, albumSimilarityCoverage.albumId))
      .where(publicAlbums(albums, includeHidden)).orderBy(albums.id);
    const edge = albumSimilarityEdges;
    const cachedEdges = await tx.select({
      source: edge.sourceAlbumId,
      target: edge.targetAlbumId,
      similarity: edge.score,
      scores: sql<Scores>`${edge.scores}`,
    }).from(edge).where(and(
      sql`exists (select 1 from ${appSettings} where ${appSettings.key} = ${graphGenerationKey})`,
      eq(edge.mode, mode),
      eq(edge.includeHidden, includeHidden),
      sql`${edge.rank} <= ${Math.min(k, 20)}`,
      gte(edge.score, minSimilarity),
    )).orderBy(edge.sourceAlbumId, edge.rank);
    return [catalog, cachedEdges] as const;
  }, { isolationLevel: "repeatable read", accessMode: "read only" });

  const modelCoverage = { metadata: 0, effnet: 0, clap: 0 };
  const nodes = catalog.map(({ coverage, ...node }) => {
    models.forEach((model, index) => {
      if ((coverage ?? 0) & (1 << index)) modelCoverage[model]++;
    });
    return node;
  });
  const ids = new Set(nodes.map(({ id }) => id));
  const edges: GraphEdge[] = cachedEdges.filter(({ source, target }) => ids.has(source) && ids.has(target));
  return { nodes, edges, modelCoverage };
}

type GraphResponse = { revision: string; body: string; bytes: number };
const graphCacheBytes = 24 * 1024 * 1024;
const graphCache = globalThis as typeof globalThis & {
  albumlogGraphResponses?: WeakMap<Database, Map<string, GraphResponse>>;
};

export async function getAlbumGraphJson(db: Database, options: GraphOptions = {}) {
  const { mode = "hybrid", k = 3, minSimilarity = 0.2, includeHidden = false } = options;
  const key = JSON.stringify([mode, k, minSimilarity, includeHidden]);
  const caches = graphCache.albumlogGraphResponses ??= new WeakMap();
  let cache = caches.get(db);
  if (!cache) {
    cache = new Map();
    caches.set(db, cache);
  }
  // Check live catalog rows as well as the background graph generation, so hiding an album
  // takes effect on the next read even if its old edges haven't been rebuilt yet.
  const { rows: [{ revision }] } = await db.execute<{ revision: string }>(sql`
    select coalesce((select ${appSettings.value}::text from ${appSettings} where ${appSettings.key} = ${graphGenerationKey}), '') ||
      ':' || coalesce(md5(string_agg(${albums.id}::text || ':' || xmin::text, ',' order by ${albums.id})), '') as revision
    from ${albums} where ${publicAlbums(albums, includeHidden)}
  `);
  const previous = cache.get(key);
  if (previous?.revision === revision) {
    cache.delete(key);
    cache.set(key, previous);
    return previous.body;
  }

  const body = JSON.stringify(await getAlbumGraphData(db, options));
  const bytes = Buffer.byteLength(body);
  if (bytes <= graphCacheBytes) {
    cache.delete(key);
    let totalBytes = bytes + [...cache.values()].reduce((total, entry) => total + entry.bytes, 0);
    for (const [oldest, entry] of cache) {
      if (totalBytes <= graphCacheBytes && cache.size < 8) break;
      cache.delete(oldest);
      totalBytes -= entry.bytes;
    }
    cache.set(key, { revision, body, bytes });
  }
  return body;
}

async function embedVibe(query: string): Promise<number[] | null> {
  const url = process.env.EMBEDDER_URL?.trim().replace(/\/+$/, "");
  if (!url) return null;

  try {
    const response = await fetch(`${url}/embed/text`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query }),
      signal: AbortSignal.timeout(8_000),
      cache: "no-store",
    });
    if (!response.ok) return null;

    const body: unknown = await response.json();
    if (!body || typeof body !== "object" || !("vector" in body)) return null;
    const { vector } = body;
    if (!Array.isArray(vector) || vector.length !== 512 ||
      !vector.every((value) => typeof value === "number" && Number.isFinite(value))) return null;

    const norm = Math.hypot(...vector);
    return norm > 0 && Number.isFinite(norm) ? vector.map((value) => value / norm) : null;
  } catch {
    return null;
  }
}

function metadataVibeSimilarity(query: string) {
  const vector = computeMetadataVector({ genres: [{ name: query }], notes: query });
  const artistScore = sql`(
    select max(similarity(${artists.name}, ${query}))
    from ${albumArtists} join ${artists} on ${albumArtists.artistId} = ${artists.id}
    where ${albumArtists.albumId} = ${albums.id}
  )`;
  const genreScore = sql`(
    select max(similarity(${genres.name}, ${query}))
    from ${albumGenres} join ${genres} on ${albumGenres.genreId} = ${genres.id}
    where ${albumGenres.albumId} = ${albums.id}
  )`;
  return sql<number>`greatest(${cosineSimilarity(albums.metadataVec, vector)},
    similarity(${albums.title}, ${query}), ${artistScore}, ${genreScore})`;
}

export async function searchByClapVibe(db: Database, query: string, { limit = 10 }: { limit?: number } = {}) {
  const vector = await embedVibe(query);
  const score = vector ? cosineSimilarity(albums.clapVec, vector) : metadataVibeSimilarity(query);
  const candidates = db.select({ ...albumSummary(albums), similarity: score.as("similarity") })
    .from(albums).where(publicAlbums(albums, false)).as("candidates");

  const matches = await db.select().from(candidates)
    .where(vector ? isNotNull(candidates.similarity) : gte(candidates.similarity, 0.2))
    .orderBy(desc(candidates.similarity), asc(candidates.id)).limit(limit);

  return { matches, fallback: vector === null };
}
