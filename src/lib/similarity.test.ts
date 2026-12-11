import { randomUUID } from "node:crypto";

import { eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import type { getDatabase } from "@/db";
import * as schema from "@/db/schema";

import { computeGraphLayout, DEFAULT_HYBRID_MIN_SIMILARITY, type GraphPositions } from "./graph-layout";
import { computeMetadataVector, updateAlbumMetadataVector } from "./metadata-vec";
import {
  getAlbumGraphData, getAlbumGraphJson, getSimilarAlbums, refreshAlbumSimilarityGraph, searchByClapVibe,
  selectAlbumPreviews, type AlbumGraph,
} from "./similarity";

const { albumArtists, albumGenres, albums, appSettings, artists, genres, tracks } = schema;
const databaseUrl = process.env.ALBUMLOG_TEST_SIMILARITY_DATABASE_URL;

describe("selectAlbumPreviews", () => {
  const localPreview = "/api/previews/d36ba941-c2c2-48df-9287-2bb57be2d52d.webm";
  const secondLocal = "/api/previews/6a6d0e3c-73a1-43c9-8753-0958df2bf512.webm";

  it("picks highlight -> spotifyLiked -> first playable preview per album", () => {
    const previews = selectAlbumPreviews([
      { albumId: "a", title: "Invalid Highlight", previewUrl: "javascript:alert(1)", highlight: true, discNumber: 1, trackNumber: 1 },
      { albumId: "a", title: "First Track", previewUrl: localPreview, discNumber: 1, trackNumber: 2 },
      { albumId: "a", title: "Liked Track", previewUrl: "https://cdn.example/liked.mp3", spotifyLiked: true, discNumber: 1, trackNumber: 3 },
      { albumId: "a", title: "Highlight Track", previewUrl: secondLocal, highlight: true, discNumber: 1, trackNumber: 4 },
      { albumId: "b", title: "Opener", previewUrl: localPreview, discNumber: 1, trackNumber: 1 },
      { albumId: "b", title: "Favorite Cut", previewUrl: secondLocal, spotifyLiked: true, discNumber: 1, trackNumber: 5 },
      { albumId: "c", title: "No Preview", previewUrl: null, highlight: true, discNumber: 1, trackNumber: 1 },
      { albumId: "c", title: "Second Disc", previewUrl: secondLocal, discNumber: 2, trackNumber: 1 },
      { albumId: "c", title: "First Playable", previewUrl: localPreview, discNumber: 1, trackNumber: 2 },
      { albumId: "d", title: "Blocked", previewUrl: "http://insecure.example/a.mp3", discNumber: 1, trackNumber: 1 },
    ]);

    expect(previews.get("a")).toEqual({ previewUrl: secondLocal, previewTrackTitle: "Highlight Track" });
    expect(previews.get("b")).toEqual({ previewUrl: secondLocal, previewTrackTitle: "Favorite Cut" });
    expect(previews.get("c")).toEqual({ previewUrl: localPreview, previewTrackTitle: "First Playable" });
    expect(previews.get("d")).toBeUndefined();
  });
});

function axis(dimensions: number, index = 0, value = 1) {
  const vector = new Array<number>(dimensions).fill(0);
  vector[index] = value;
  return vector;
}

// Exercise the actual pgvector and pg_trgm operators in an empty, migrated test database.
describe.skipIf(!databaseUrl)("similarity with PostgreSQL", () => {
  let pool: Pool;
  let db: ReturnType<typeof getDatabase>["db"];
  const reference = randomUUID();
  const metadataOnly = randomUUID();
  const mixed = randomUUID();
  const complete = randomUUID();
  const unembedded = randomUUID();
  const hidden = randomUUID();
  const inProgress = randomUUID();
  const artistId = randomUUID();
  const genreId = randomUUID();
  const vectors = { metadataVec: axis(384), effnetVec: axis(1280), clapVec: axis(512) };

  beforeAll(async () => {
    pool = new Pool({ connectionString: databaseUrl });
    db = drizzle(pool, { schema });
    await db.transaction(async (tx) => {
      await tx.insert(albums).values([
        { id: reference, slug: reference, title: "Reference", status: "reviewed", ...vectors },
        { id: metadataOnly, slug: metadataOnly, title: "Metadata", rating: 88, releaseType: "ep", metadataVec: axis(384), effnetVec: axis(1280, 0, 0) },
        {
          id: mixed, slug: mixed, title: "Mixed", status: "pending_review", rating: null, releaseType: "live",
          metadataVec: axis(384, 1), effnetVec: axis(1280),
        },
        {
          id: complete, slug: complete, title: "Complete",
          ...vectors, metadataVec: axis(384, 1), effnetVec: axis(1280, 0, -1),
        },
        { id: unembedded, slug: unembedded, title: "Copper Rooms", releaseDate: "1997", notes: "Velvet pulse" },
        { id: hidden, slug: hidden, title: "Copper Rooms", hidden: true, ...vectors },
        { id: inProgress, slug: inProgress, title: "Copper Rooms", status: "in_progress", ...vectors },
      ]);
      await tx.insert(artists).values({ id: artistId, slug: artistId, name: "Silver Branch" });
      await tx.insert(genres).values({ id: genreId, slug: genreId, name: "Desert Jazz" });
      await tx.insert(albumArtists).values([
        { albumId: unembedded, artistId, position: 0 },
        { albumId: metadataOnly, artistId, position: 0 },
      ]);
      await tx.insert(tracks).values([
        { albumId: metadataOnly, trackNumber: 1, title: "Opener", previewUrl: "/api/previews/d36ba941-c2c2-48df-9287-2bb57be2d52d.webm" },
        { albumId: metadataOnly, trackNumber: 2, title: "Standout", previewUrl: "/api/previews/6a6d0e3c-73a1-43c9-8753-0958df2bf512.webm", highlight: true },
        { albumId: mixed, trackNumber: 1, title: "Liked Cut", previewUrl: "/api/previews/d36ba941-c2c2-48df-9287-2bb57be2d52d.webm", spotifyLiked: true },
      ]);
      await tx.insert(albumGenres).values({ albumId: unembedded, genreId, weight: 0.75 });
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    try {
      if (db) {
        await db.delete(albums).where(inArray(albums.id, [
          reference, metadataOnly, mixed, complete, unembedded, hidden, inProgress,
        ]));
        await db.delete(artists).where(eq(artists.id, artistId));
        await db.delete(genres).where(eq(genres.id, genreId));
      }
    } finally {
      await pool?.end();
    }
  });

  it("renormalizes available weights and includes per-model scores", async () => {
    const matches = (await getSimilarAlbums(db, reference))!;
    expect(matches.map(({ id }) => id)).toEqual([metadataOnly, mixed, complete]);
    expect(matches[0].scores).toEqual({ hybrid: 1, metadata: 1, effnet: null, clap: null });
    expect(matches[0]).toMatchObject({
      rating: 88,
      releaseType: "ep",
      artists: [{ id: artistId, slug: artistId, name: "Silver Branch" }],
      previewUrl: "/api/previews/6a6d0e3c-73a1-43c9-8753-0958df2bf512.webm",
      previewTrackTitle: "Standout",
    });
    expect(matches[1].scores).toMatchObject({ metadata: 0, effnet: 1, clap: null });
    expect(matches[1]).toMatchObject({
      rating: null,
      releaseType: "live",
      artists: [],
      previewUrl: "/api/previews/d36ba941-c2c2-48df-9287-2bb57be2d52d.webm",
      previewTrackTitle: "Liked Cut",
    });
    expect(matches[1].similarity).toBeCloseTo(0.80);
    expect(matches[2].scores).toMatchObject({ metadata: 0, effnet: -1, clap: 1 });
    expect(matches[2]).toMatchObject({ artists: [], previewUrl: null, previewTrackTitle: null });
    expect(matches[2].similarity).toBeCloseTo(-0.80);
  });

  it("uses the requested model and skips albums missing a usable vector for it", async () => {
    const matches = (await getSimilarAlbums(db, reference, { mode: "effnet" }))!;
    expect(matches.map(({ id, similarity }) => ({ id, similarity }))).toEqual([
      { id: mixed, similarity: 1 },
      { id: complete, similarity: -1 },
    ]);
    expect(await getSimilarAlbums(db, metadataOnly, { mode: "effnet" })).toEqual([]);
    expect(await getSimilarAlbums(db, reference, { mode: "metadata", limit: 1 })).toMatchObject([{ id: metadataOnly }]);
    expect(await getSimilarAlbums(db, reference, { mode: "clap" })).toMatchObject([{ id: complete }]);
  });

  it("returns null for missing, hidden and in-progress sources by default", async () => {
    for (const id of [randomUUID(), hidden, inProgress]) {
      expect(await getSimilarAlbums(db, id)).toBeNull();
    }
    expect(await getSimilarAlbums(db, unembedded)).toEqual([]);
    expect(await getSimilarAlbums(db, reference, { includeHidden: true })).toContainEqual(expect.objectContaining({ id: hidden }));
  });

  it("returns visible nodes, top-k edges above the threshold and model coverage", async () => {
    await refreshAlbumSimilarityGraph(db);
    const { nodes, edges, modelCoverage } = await getAlbumGraphData(db, { k: 1, minSimilarity: 0.2 });
    expect(nodes.map(({ id }) => id).sort()).toEqual([reference, metadataOnly, mixed, complete, unembedded].sort());
    expect(edges.filter(({ source }) => source === reference)).toMatchObject([
      { source: reference, target: metadataOnly, similarity: 1 },
    ]);
    expect(edges.every(({ similarity }) => similarity >= 0.2)).toBe(true);
    expect(new Set(edges.map(({ source }) => source)).size).toBe(edges.length);
    expect(modelCoverage).toEqual({ metadata: 4, effnet: 3, clap: 2 });
    expect((await getAlbumGraphData(db, { includeHidden: true })).nodes).toContainEqual(expect.objectContaining({ id: hidden }));
  });

  it("replaces older cached edges even when no album is dirty", async () => {
    await refreshAlbumSimilarityGraph(db);
    await db.delete(appSettings)
      .where(eq(appSettings.key, "album_similarity_generation_v2"));
    expect((await getAlbumGraphData(db)).edges).toEqual([]);

    await refreshAlbumSimilarityGraph(db);
    expect((await getAlbumGraphData(db)).edges).toContainEqual(expect.objectContaining({
      source: reference, target: mixed, similarity: 0.8,
    }));
  });

  it("refreshes cached edges after audio vector and visibility changes", async () => {
    const { edges } = await getAlbumGraphData(db, { mode: "clap", k: 1 });
    expect(edges).toContainEqual(expect.objectContaining({ source: reference, target: complete, similarity: 1 }));
    try {
      await db.update(albums).set({ clapVec: axis(512, 0, -1) }).where(eq(albums.id, complete));
      const options = { mode: "clap", k: 1 } as const;
      const beforeRebuild = JSON.parse(await getAlbumGraphJson(db, options));
      expect(beforeRebuild.edges).toContainEqual(expect.objectContaining({ source: reference, target: complete }));
      await refreshAlbumSimilarityGraph(db);
      const updated = JSON.parse(await getAlbumGraphJson(db, options)) as Awaited<ReturnType<typeof getAlbumGraphData>>;
      expect(updated.edges.some(({ source }) => source === reference)).toBe(false);
      expect((await getAlbumGraphData(db, { mode: "clap", k: 1, includeHidden: true })).edges)
        .toContainEqual(expect.objectContaining({ source: reference, target: hidden, similarity: 1 }));

      await db.update(albums).set({ hidden: false }).where(eq(albums.id, hidden));
      await refreshAlbumSimilarityGraph(db);
      expect((await getAlbumGraphData(db, { mode: "clap", k: 1 })).edges)
        .toContainEqual(expect.objectContaining({ source: reference, target: hidden, similarity: 1 }));
    } finally {
      await db.update(albums).set({ clapVec: axis(512) }).where(eq(albums.id, complete));
      await db.update(albums).set({ hidden: true }).where(eq(albums.id, hidden));
    }
  });

  it("invalidates cached graph responses when a node is hidden before its edges are rebuilt", async () => {
    await refreshAlbumSimilarityGraph(db);
    const options = { mode: "clap", k: 2 } as const;
    const visible = JSON.parse(await getAlbumGraphJson(db, options));
    expect(visible.nodes).toContainEqual(expect.objectContaining({ id: complete }));
    expect(visible.edges).toContainEqual(expect.objectContaining({ source: reference, target: complete }));
    expect(await getAlbumGraphJson(db, options)).toBe(JSON.stringify(visible));
    try {
      await db.update(albums).set({ hidden: true }).where(eq(albums.id, complete));
      const updated = JSON.parse(await getAlbumGraphJson(db, options));
      expect(updated.nodes).not.toContainEqual(expect.objectContaining({ id: complete }));
      expect(updated.edges).not.toContainEqual(expect.objectContaining({ target: complete }));
      expect(updated.edges).not.toContainEqual(expect.objectContaining({ source: complete }));
    } finally {
      await db.update(albums).set({ hidden: false }).where(eq(albums.id, complete));
    }
  });

  it("persists one warm-start layout per mode across response filters", async () => {
    await refreshAlbumSimilarityGraph(db);
    const first = JSON.parse(await getAlbumGraphJson(db)) as AlbumGraph;
    const previousPositions: GraphPositions = Object.fromEntries(first.nodes.map(({ id, x, y }) => [id, [x, y]]));
    expect(first.nodes.every(({ x, y }) => Number.isFinite(x) && Number.isFinite(y))).toBe(true);

    const added = randomUUID();
    await db.insert(albums).values({ id: added, slug: added, title: "New record", ...vectors });
    try {
      await refreshAlbumSimilarityGraph(db);
      const [normal, filtered] = await Promise.all([
        getAlbumGraphJson(db),
        getAlbumGraphJson(db, { k: 1, minSimilarity: 0.9 }),
      ]).then((responses) => responses.map((body) => JSON.parse(body) as AlbumGraph));

      const minSimilarity = DEFAULT_HYBRID_MIN_SIMILARITY;
      const canonical = await getAlbumGraphData(db, { minSimilarity });
      const expected = await computeGraphLayout(canonical.nodes, canonical.edges, { previousPositions, minSimilarity });
      const positions: GraphPositions = Object.fromEntries(normal.nodes.map(({ id, x, y }) => [id, [x, y]]));
      expect(normal.nodes).toEqual(filtered.nodes);
      expect(positions).toEqual(expected.positions);
      expect(positions[added]).toBeDefined();
      const [stored] = await db.select({ value: appSettings.value }).from(appSettings)
        .where(eq(appSettings.key, "album_graph_layout:hybrid"));
      expect(stored.value).toMatchObject({ positions });
    } finally {
      await db.delete(albums).where(eq(albums.id, added));
    }
  });

  it("posts the query with an 8 second deadline and ranks using CLAP", async () => {
    vi.stubEnv("EMBEDDER_URL", "http://embedder:8100/");
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const fetchText = vi.fn().mockResolvedValue(Response.json({ vector: axis(512) }));
    vi.stubGlobal("fetch", fetchText);

    const result = await searchByClapVibe(db, "ambient guitar", { limit: 2 });
    expect(timeout).toHaveBeenCalledWith(8_000);
    expect(fetchText).toHaveBeenCalledWith("http://embedder:8100/embed/text", expect.objectContaining({
      method: "POST", body: JSON.stringify({ query: "ambient guitar" }),
    }));
    expect(result.fallback).toBe(false);
    expect(result.matches.map(({ id }) => id).sort()).toEqual([reference, complete].sort());
    expect(result.matches.every(({ similarity }) => similarity === 1)).toBe(true);
  });

  it("falls back to title, artist and genre trigrams without an embedder", async () => {
    vi.stubEnv("EMBEDDER_URL", "");
    const fetchText = vi.fn();
    vi.stubGlobal("fetch", fetchText);
    for (const query of ["Coper Rooms", "Desert Jaz"]) {
      const result = await searchByClapVibe(db, query, { limit: 1 });
      expect(result).toMatchObject({ fallback: true, matches: [{ id: unembedded }] });
    }
    const artistResult = await searchByClapVibe(db, "Silver Brnch", { limit: 2 });
    expect(artistResult.fallback).toBe(true);
    expect(artistResult.matches.map(({ id }) => id).sort()).toEqual([unembedded, metadataOnly].sort());
    expect(fetchText).not.toHaveBeenCalled();
  });

  it("falls back on outages and invalid vectors", async () => {
    vi.stubEnv("EMBEDDER_URL", "http://embedder:8100");
    const fetchText = vi.fn().mockRejectedValueOnce(new TypeError("offline"))
      .mockResolvedValueOnce(Response.json({ vector: [1, 2, 3] }))
      .mockResolvedValueOnce(Response.json({ vector: axis(512, 0, 0) }));
    vi.stubGlobal("fetch", fetchText);

    for (let attempt = 0; attempt < 3; attempt++) {
      expect(await searchByClapVibe(db, "Copper Rooms")).toMatchObject({
        fallback: true, matches: [{ id: unembedded }],
      });
    }
  });

  it("persists metadata from the album and its linked taxonomy", async () => {
    const vector = await updateAlbumMetadataVector(db, unembedded);
    expect(vector).toEqual(computeMetadataVector({
      releaseType: "album", releaseYear: 1997, notes: "Velvet pulse",
      artists: [{ id: artistId, name: "Silver Branch" }],
      genres: [{ name: "Desert Jazz", weight: 0.75 }],
    }));
    const [row] = await db.select({ metadata: albums.metadataVec }).from(albums).where(eq(albums.id, unembedded));
    expect(row.metadata).toHaveLength(384);
    row.metadata!.forEach((value, index) => expect(value).toBeCloseTo(vector![index], 6));
    expect(await updateAlbumMetadataVector(db, randomUUID())).toBeNull();
  });

  it("finds text represented only in a stored metadata vector", async () => {
    vi.stubEnv("EMBEDDER_URL", undefined);
    await db.update(albums).set({ metadataVec: computeMetadataVector({ notes: "Velvet pulse" }) })
      .where(eq(albums.id, unembedded));
    expect(await searchByClapVibe(db, "velvet pulse", { limit: 1 })).toMatchObject({
      fallback: true, matches: [{ id: unembedded }],
    });
  });
});
