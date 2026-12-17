import { setImmediate } from "node:timers/promises";

import { and, asc, desc, eq, gte, inArray, isNotNull, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import type { getDatabase } from "@/db";
import { albumArtists, albumGenres, albums, albumSimilarityCoverage, albumSimilarityEdges, appSettings, artists, genres, tracks } from "@/db/schema";

import { computeGraphLayout, DEFAULT_HYBRID_MIN_SIMILARITY, hasGraphPosition, type GraphPositions } from "./graph-layout";
import { computeMetadataVector } from "./metadata-vec";
import { playablePreviewUrl } from "./preview-url";

const models = ["metadata", "effnet", "clap"] as const;
export const similarityModes = ["hybrid", ...models] as const;
export type SimilarityMode = typeof similarityModes[number];

type Database = ReturnType<typeof getDatabase>["db"];
type Scores = Record<SimilarityMode, number | null>;
const graphGenerationKey = "album_similarity_generation_v2";
type AlbumSummary = Pick<typeof albums.$inferSelect, "id" | "slug" | "title" | "status" | "coverPath" | "coverUrl">;
type SimilarAlbumSummary = AlbumSummary & Pick<typeof albums.$inferSelect, "rating" | "releaseType">;
type SimilarArtist = Pick<typeof artists.$inferSelect, "id" | "slug" | "name">;
type Match = { similarity: number; scores: Scores };
type SimilarAlbumRow = Match & SimilarAlbumSummary;
export type SimilarAlbum = SimilarAlbumRow & {
  artists: SimilarArtist[];
  previewUrl: string | null;
  previewTrackTitle: string | null;
};
type GraphEdge = Match & { source: string; target: string };

export type PreviewCandidate = {
  albumId: string;
  title: string;
  previewUrl: string | null;
  highlight?: boolean;
  spotifyLiked?: boolean;
  discNumber?: number;
  trackNumber?: number;
};

/** Pick one playable preview per album, preferring highlighted tracks, then Spotify-liked tracks, then track order. */
export function selectAlbumPreviews(rows: readonly PreviewCandidate[]) {
  const ordered = [...rows].sort((a, b) =>
    Number(Boolean(b.highlight)) - Number(Boolean(a.highlight))
    || Number(Boolean(b.spotifyLiked)) - Number(Boolean(a.spotifyLiked))
    || (a.discNumber ?? 1) - (b.discNumber ?? 1)
    || (a.trackNumber ?? 0) - (b.trackNumber ?? 0));
  const previews = new Map<string, { previewUrl: string; previewTrackTitle: string }>();
  for (const row of ordered) {
    const previewUrl = playablePreviewUrl(row.previewUrl);
    if (previewUrl && !previews.has(row.albumId)) {
      previews.set(row.albumId, { previewUrl, previewTrackTitle: row.title });
    }
  }
  return previews;
}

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
): Promise<SimilarAlbum[] | null> {
  const nearest = rankedMatches({ mode, limit, filter: publicAlbums(candidate, includeHidden) });
  const similarColumns = sql.join([
    summaryColumns(albums),
    sql`${albums.rating} as ${sql.identifier("rating")}`,
    sql`${albums.releaseType} as ${sql.identifier("releaseType")}`,
  ], sql`, `);
  const { rows } = await db.execute<SimilarAlbumRow | { id: null }>(sql`
    select ${similarColumns}, nearest.similarity, nearest.scores
    from ${albums} as source_album
    left join lateral (${nearest}) as nearest on true
    left join ${albums} on ${albums.id} = nearest.id
    where ${eq(source.id, albumId)} and ${publicAlbums(source, includeHidden)}
    order by nearest.similarity desc nulls last, nearest.id
  `);
  if (!rows.length) return null;

  const matches = rows.filter((row): row is SimilarAlbumRow => row.id !== null);
  if (!matches.length) return [];

  const ids = [...new Set(matches.map(({ id }) => id))];
  const [credits, previewRows] = await Promise.all([
    db.select({
      albumId: albumArtists.albumId,
      artist: { id: artists.id, slug: artists.slug, name: artists.name },
    })
      .from(albumArtists)
      .innerJoin(artists, eq(albumArtists.artistId, artists.id))
      .where(inArray(albumArtists.albumId, ids))
      .orderBy(asc(albumArtists.position), asc(artists.id)),
    db.select({
      albumId: tracks.albumId,
      title: tracks.title,
      previewUrl: tracks.previewUrl,
      highlight: tracks.highlight,
      spotifyLiked: tracks.spotifyLiked,
      discNumber: tracks.discNumber,
      trackNumber: tracks.trackNumber,
    })
      .from(tracks)
      .where(and(inArray(tracks.albumId, ids), isNotNull(tracks.previewUrl)))
      .orderBy(desc(tracks.highlight), desc(tracks.spotifyLiked), asc(tracks.discNumber), asc(tracks.trackNumber), asc(tracks.id)),
  ]);

  const artistsByAlbum = Map.groupBy(credits, (credit) => credit.albumId);
  const previews = selectAlbumPreviews(previewRows);
  return matches.map((match) => ({
    ...match,
    artists: artistsByAlbum.get(match.id)?.map(({ artist }) => artist) ?? [],
    ...(previews.get(match.id) ?? { previewUrl: null, previewTrackTitle: null }),
  }));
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

type GraphReader = Pick<Database, "select" | "execute">;
type ResolvedGraphOptions = Required<GraphOptions>;

function resolveGraphOptions({ mode = "hybrid", k = 3, minSimilarity = 0.2, includeHidden = false }: GraphOptions): ResolvedGraphOptions {
  return { mode, k, minSimilarity, includeHidden };
}

function readGraphEdges(db: GraphReader, { mode, k, minSimilarity, includeHidden }: ResolvedGraphOptions) {
  const edge = albumSimilarityEdges;
  return db.select({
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
}

async function readGraphData(db: GraphReader, options: ResolvedGraphOptions) {
  const catalog = await db.select({ ...albumSummary(albums), coverage: albumSimilarityCoverage.models })
    .from(albums).leftJoin(albumSimilarityCoverage, eq(albums.id, albumSimilarityCoverage.albumId))
    .where(publicAlbums(albums, options.includeHidden)).orderBy(albums.id);
  const cachedEdges = await readGraphEdges(db, options);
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

export function getAlbumGraphData(db: Database, options: GraphOptions = {}) {
  return db.transaction((tx) => readGraphData(tx, resolveGraphOptions(options)),
    { isolationLevel: "repeatable read", accessMode: "read only" });
}

export type AlbumGraph = Omit<Awaited<ReturnType<typeof getAlbumGraphData>>, "nodes"> & {
  nodes: (AlbumSummary & { x: number; y: number })[];
};

export type CompactAlbumGraph = {
  nodes: {
    id: string;
    slug: string;
    title: string;
    status: AlbumSummary["status"];
    coverPath: string | null;
    coverUrl: string | null;
    x: number;
    y: number;
  }[];
  /** Indexed edge tuples: [sourceIndex, targetIndex, similarity] */
  edges: [number, number, number][];
  modelCoverage: { metadata: number; effnet: number; clap: number };
};

export function compactAlbumGraph(graph: AlbumGraph): CompactAlbumGraph {
  const idToIndex = new Map<string, number>();
  const nodes = graph.nodes.map((node, index) => {
    idToIndex.set(node.id, index);
    return {
      id: node.id,
      slug: node.slug,
      title: node.title,
      status: node.status,
      coverPath: node.coverPath,
      // Omit redundant remote coverUrl when a local WebP thumbnail coverPath is present.
      coverUrl: node.coverPath ? null : node.coverUrl,
      x: Math.round(node.x * 10) / 10,
      y: Math.round(node.y * 10) / 10,
    };
  });
  const edges: [number, number, number][] = [];
  for (const edge of graph.edges) {
    const s = idToIndex.get(edge.source);
    const t = idToIndex.get(edge.target);
    if (s === undefined || t === undefined) continue;
    // Floor at 4 decimals so an edge just below a threshold (e.g. 0.7299) never rounds up across the cutoff.
    edges.push([s, t, Math.floor(edge.similarity * 10000) / 10000]);
  }
  return { nodes, edges, modelCoverage: graph.modelCoverage };
}

const compactGraphCache = globalThis as typeof globalThis & {
  albumlogCompactGraphCache?: WeakMap<Database, Map<string, { fullBody: string; compactBody: string }>>;
};

export async function getCompactAlbumGraphJson(db: Database, options: GraphOptions = {}) {
  const fullBody = await getAlbumGraphJson(db, options);
  const resolved = resolveGraphOptions(options);
  const key = JSON.stringify([resolved.mode, resolved.k, resolved.minSimilarity, resolved.includeHidden]);
  const caches = (compactGraphCache.albumlogCompactGraphCache ??= new WeakMap());
  let cache = caches.get(db);
  if (!cache) {
    cache = new Map();
    caches.set(db, cache);
  }
  const hit = cache.get(key);
  if (hit && hit.fullBody === fullBody) return hit.compactBody;
  const compactBody = JSON.stringify(compactAlbumGraph(JSON.parse(fullBody) as AlbumGraph));
  if (cache.size >= 16) {
    const oldest = cache.keys().next().value;
    if (oldest) cache.delete(oldest);
  }
  cache.set(key, { fullBody, compactBody });
  return compactBody;
}

const layoutVersion = "3";
type GraphRevision = { revision: string; layoutRevision: string };
async function readGraphRevision(db: GraphReader, includeHidden: boolean) {
  const { rows: [revision] } = await db.execute<GraphRevision>(sql`
    select generation || ':' || coalesce(md5(string_agg(${albums.id}::text || ':' || ${albums}.xmin::text, ',' order by ${albums.id})), '') as revision,
      ${layoutVersion} || ':' || generation || ':' || coalesce(md5(string_agg(${albums.id}::text, ',' order by ${albums.id})), '') as "layoutRevision"
    from ${albums}
    cross join (select coalesce((select ${appSettings.value}::text from ${appSettings} where ${appSettings.key} = ${graphGenerationKey}), '') as generation) as graph
    where ${publicAlbums(albums, includeHidden)}
    group by generation
  `);
  return revision ?? { revision: "", layoutRevision: "" };
}

type StoredGraphLayout = { revision: string; positions: GraphPositions };

async function buildGraphResponse(db: Database, options: ResolvedGraphOptions) {
  const { mode, includeHidden } = options;
  const layoutKey = `album_graph_layout:${mode}${includeHidden ? ":include_hidden" : ""}`;
  for (;;) {
    try {
      return await db.transaction(async (tx) => {
        const { revision, layoutRevision } = await readGraphRevision(tx, includeHidden);
        const data = await readGraphData(tx, options);
        if (!data.nodes.length) return { revision, body: JSON.stringify(data) };

        const [stored] = await tx.select({ value: sql<StoredGraphLayout>`${appSettings.value}` })
          .from(appSettings).where(eq(appSettings.key, layoutKey));
        let positions = stored?.value?.positions;
        if (!positions || stored.value.revision !== layoutRevision || data.nodes.some(({ id }) => {
          const point = positions[id];
          return !Array.isArray(point) || !hasGraphPosition(point[0], point[1]);
        })) {
          // All response filters share one layout per mode. The default map's visible
          // links determine its geometry, independent of which API request fills the cache.
          const minSimilarity = mode === "hybrid" ? DEFAULT_HYBRID_MIN_SIMILARITY : 0;
          const k = 3;
          const edges = options.k === k && options.minSimilarity === minSimilarity
            ? data.edges : await readGraphEdges(tx, { mode, k, minSimilarity, includeHidden });
          const previousPositions = stored?.value?.revision?.startsWith(`${layoutVersion}:`) ? positions : undefined;
          ({ positions } = await computeGraphLayout(data.nodes, edges, {
            previousPositions, minSimilarity, yieldControl: setImmediate,
          }));
          const value = { revision: layoutRevision, positions };
          await tx.insert(appSettings).values({ key: layoutKey, value }).onConflictDoUpdate({
            target: appSettings.key, set: { value, updatedAt: new Date() },
          });
        }
        const nodes = data.nodes.map((node) => {
          const [x, y] = positions[node.id];
          return { ...node, x, y };
        });
        return { revision, body: JSON.stringify({ ...data, nodes } satisfies AlbumGraph) };
      }, { isolationLevel: "repeatable read" });
    } catch (error) {
      // If another request filled the layout from a newer snapshot, reload its positions.
      const cause = error instanceof Error ? error.cause : undefined;
      if (!cause || typeof cause !== "object" || !("code" in cause) || cause.code !== "40001") throw error;
    }
  }
}

type GraphResponse = { revision: string; body: string; bytes: number };
type GraphCache = {
  responses: Map<string, GraphResponse>;
  building: Map<string, ReturnType<typeof buildGraphResponse>>;
};
const graphCacheBytes = 24 * 1024 * 1024;
const graphCache = globalThis as typeof globalThis & {
  albumlogGraphResponseCaches?: WeakMap<Database, GraphCache>;
};

export async function getAlbumGraphJson(db: Database, options: GraphOptions = {}) {
  const resolved = resolveGraphOptions(options);
  const { mode, k, minSimilarity, includeHidden } = resolved;
  const key = JSON.stringify([mode, k, minSimilarity, includeHidden]);
  const caches = graphCache.albumlogGraphResponseCaches ??= new WeakMap();
  let cache = caches.get(db);
  if (!cache) {
    cache = { responses: new Map(), building: new Map() };
    caches.set(db, cache);
  }
  const { responses, building } = cache;
  // Check live catalog rows as well as the background graph generation, so hiding an album
  // takes effect on the next read even if its old edges haven't been rebuilt yet.
  const current = await readGraphRevision(db, includeHidden);
  const previous = responses.get(key);
  if (previous?.revision === current.revision) {
    responses.delete(key);
    responses.set(key, previous);
    return previous.body;
  }

  const layoutScope = JSON.stringify([mode, includeHidden]);
  const pending = building.get(layoutScope);
  if (pending) {
    await pending.catch(() => undefined);
    return getAlbumGraphJson(db, resolved);
  }
  const build = buildGraphResponse(db, resolved);
  building.set(layoutScope, build);
  try {
    const { body, revision } = await build;
    const bytes = Buffer.byteLength(body);
    if (bytes <= graphCacheBytes) {
      responses.delete(key);
      let totalBytes = bytes + [...responses.values()].reduce((total, entry) => total + entry.bytes, 0);
      for (const [oldest, entry] of responses) {
        if (totalBytes <= graphCacheBytes && responses.size < 8) break;
        responses.delete(oldest);
        totalBytes -= entry.bytes;
      }
      responses.set(key, { revision, body, bytes });
    }
    return body;
  } finally {
    building.delete(layoutScope);
  }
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
