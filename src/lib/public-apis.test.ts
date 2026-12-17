import { randomUUID } from "node:crypto";

import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { POST as addDiscovery } from "@/app/api/admin/listen-to/add/route";
import { GET as albumDetail } from "@/app/api/albums/[slug]/route";
import { GET as artistDetail } from "@/app/api/artists/[slug]/route";
import { GET as artistIndex } from "@/app/api/artists/route";
import { GET as facets } from "@/app/api/catalog/facets/route";
import { GET as catalog } from "@/app/api/catalog/route";
import { GET as genreDetail } from "@/app/api/genres/[slug]/route";
import { GET as genreIndex } from "@/app/api/genres/route";
import { GET as pickAlbum } from "@/app/api/listen-to/random/route";
import { GET as queue } from "@/app/api/listen-to/route";
import { GET as nowPlaying } from "@/app/api/now-playing/route";
import { GET as recap } from "@/app/api/recap/route";
import { GET as stats } from "@/app/api/stats/route";
import { getDatabase } from "@/db";
import { albumArtists, albumGenres, albums, albumSimilarityEdges, appSettings, artists, externalDiscoveryCache, genres, jobs, listenEvents, playbackState, tracks } from "@/db/schema";
import { getInitialCatalogFacets } from "@/lib/public-catalog";
import {
  getPublicArtistsAtlas, getPublicArtistsBrowse, getPublicArtistsMap, getPublicGenresAtlas, popularityWeight,
} from "@/lib/public-discovery";
import { SpotifyError } from "@/lib/spotify";
import { pollSpotifyPlayback } from "@/lib/tracker";

const { auth, librarySave } = vi.hoisted(() => ({ auth: { signedIn: false }, librarySave: vi.fn() }));
vi.mock("@/lib/auth", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/auth")>();
  return { ...real, requireAdminApi: async () => auth.signedIn ? null : real.adminJson({ error: "Unauthorized" }, 401) };
});
vi.mock("@/lib/scheduler", () => ({
  runWithSpotifyLibrary: (operation: (spotify: { saveAlbumsToLibrary: typeof librarySave }) => unknown) =>
    operation({ saveAlbumsToLibrary: librarySave }),
}));

const origin = "http://albumlog.test";
const dbUrl = process.env.ALBUMLOG_TEST_PUBLIC_DATABASE_URL;
const request = (path: string) => new Request(origin + "/api" + path);
const slugContext = (slug: string) => ({ params: Promise.resolve({ slug }) });

function addRequest(body: unknown, headers: Record<string, string> = {}) {
  return new Request(origin + "/api/admin/listen-to/add", {
    method: "POST", headers: { Origin: origin, "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("public API validation", () => {
  it("smoothly shifts probability across a small queue around balanced focus", () => {
    const probabilities = (focus: number) => {
      const weights = [0, 1, 2].map((rank) => popularityWeight(rank, 3, focus));
      return weights.map((weight) => weight / weights.reduce((sum, value) => sum + value, 0));
    };
    const [high, , low] = probabilities(0);
    expect(high).toBeGreaterThan(0);
    expect(high).toBeLessThan(low);
    expect(probabilities(25)[0]).toBeGreaterThan(high);
    expect(probabilities(50)).toEqual([1 / 3, 1 / 3, 1 / 3]);
    expect(probabilities(75)[0]).toBeGreaterThan(1 / 3);
    expect(probabilities(100)).toEqual(probabilities(0).reverse());
    expect(popularityWeight(0, 1, 100)).toBe(1);
  });

  it("rejects malformed catalog ranges, dates and pagination", async () => {
    for (const query of ["limit=101", "page=0", "q=%00", "ratingMin=80&ratingMax=20", "ratingMin=39.5", "ratingMax=101", "explicit=maybe",
      "releaseYearMin=2020&releaseYearMax=2019", "listenedFrom=2024-02-30", "genre=%00", "sort=unknown"]) {
      expect((await catalog(request("/catalog?" + query))).status, query).toBe(400);
    }
  });

  it("rejects invalid random, stats and recap parameters before querying", async () => {
    expect((await pickAlbum(request("/listen-to/random?popularityFocus=101"))).status).toBe(400);
    expect((await stats(request("/stats?year=25"))).status).toBe(400);
    expect((await recap(request("/recap?since=2025-01-01"))).status).toBe(400);
    expect((await recap(request("/recap?since=2025-02-30T00:00:00Z"))).status).toBe(400);
  });

  it("returns 404 for empty or NUL genre and artist detail slugs before querying", async () => {
    expect((await genreDetail(request("/genres/"), slugContext(""))).status).toBe(404);
    expect((await genreDetail(request("/genres/%00"), slugContext("rock\0"))).status).toBe(404);
    expect((await artistDetail(request("/artists/"), slugContext(""))).status).toBe(404);
    expect((await artistDetail(request("/artists/%00"), slugContext("radiohead\0"))).status).toBe(404);
  });

  it("rejects fractional, malformed, and oversized queue pagination", async () => {
    for (const query of [
      "page=0", "page=1.5", "page=10001", "page=9007199254740991", "page=1e2", "page=0x10",
      "limit=0", "limit=1.5", "limit=101", "limit=", "pageSize=1.5", "pageSize=101",
    ]) {
      expect((await queue(request("/listen-to?" + query))).status, query).toBe(400);
    }
  });

  it("rejects malformed nearby queue queries", async () => {
    expect((await queue(request("/listen-to?nearAlbumId=bad"))).status).toBe(400);
    expect((await queue(request(`/listen-to?nearAlbumId=${randomUUID()}&mode=unknown`))).status).toBe(400);
  });

  it("guards discovery adds and validates the discovery and Spotify IDs", async () => {
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", origin);
    auth.signedIn = false;
    expect((await addDiscovery(addRequest({}))).status).toBe(401);
    auth.signedIn = true;
    expect((await addDiscovery(addRequest({}, { Origin: "https://other.test" }))).status).toBe(403);
    expect((await addDiscovery(addRequest({}, { "Content-Type": "text/plain" }))).status).toBe(415);
    expect((await addDiscovery(addRequest({ discoveryId: "bad" }))).status).toBe(400);
    expect((await addDiscovery(addRequest({ discoveryId: randomUUID(), spotifyId: "bad" }))).status).toBe(400);
  });
});

// Dedicated, migrated test database. This suite resets its catalog and playback tables.
describe.skipIf(!dbUrl)("public API routes with PostgreSQL", () => {
  let db: ReturnType<typeof getDatabase>["db"];

  beforeEach(async () => {
    vi.stubEnv("DATABASE_URL", dbUrl);
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", origin);
    db = getDatabase().db;
    await db.execute(sql`truncate albums, artists, genres, jobs, app_settings, playback_state cascade`);
  });

  afterAll(async () => {
    vi.stubEnv("DATABASE_URL", dbUrl);
    await getDatabase().pool.end();
    vi.unstubAllEnvs();
  });

  async function seed() {
    const [reviewed, pending, queued, hidden, inProgress] = await db.insert(albums).values([
      {
        slug: "ok-computer", title: "OK Computer", status: "reviewed", rating: 95, favorite: true,
        releaseYear: 1997, releaseDate: "1997-05-21", lengthMs: 3_600_000, notes: "Notes",
        firstListenedAt: new Date("2024-12-31T23:00:00Z"), lastListenedAt: new Date("2025-02-01T18:00:00Z"),
        reviewBody: "Review", lastfmPlaycount: 5000n, explicit: true, coverPath: "ok-computer.jpg",
      },
      {
        slug: "new-ep", title: "New EP", status: "pending_review", releaseType: "ep", releaseYear: 2024,
        lengthMs: 1_800_000, lastListenedAt: new Date("2025-03-01T01:00:00Z"), unreleased: true,
      },
      { slug: "kid-a", title: "Kid A", status: "listen_to", lastfmPlaycount: 9_007_199_254_740_993n, releaseYear: 2000 },
      { slug: "secret", title: "Radiohead secret", status: "reviewed", hidden: true, favorite: true, rating: 1 },
      { slug: "in-progress", title: "Radiohead in progress", status: "in_progress" },
    ]).returning();
    const [radiohead, broadcast, privateArtist] = await db.insert(artists).values([
      { slug: "radiohead", name: "Radiohead", imageUrl: "https://example.test/image.jpg" },
      { slug: "broadcast", name: "Broadcast" },
      { slug: "secret", name: "Secret artist" },
    ]).returning();
    const [altRock, electronic, unused] = await db.insert(genres).values([
      { slug: "alt-rock", name: "Alternative Rock", colorToken: "blue" },
      { slug: "electronic", name: "Electronic" },
      { slug: "unused", name: "Unused" },
    ]).returning();
    await db.insert(albumArtists).values([
      { albumId: reviewed.id, artistId: radiohead.id, position: 0 },
      { albumId: reviewed.id, artistId: broadcast.id, position: 1, role: "featured" },
      { albumId: queued.id, artistId: radiohead.id, position: 0 },
      { albumId: pending.id, artistId: broadcast.id, position: 0 },
      { albumId: hidden.id, artistId: privateArtist.id, position: 0 },
    ]);
    await db.insert(albumGenres).values([
      { albumId: reviewed.id, genreId: altRock.id },
      { albumId: reviewed.id, genreId: electronic.id },
      { albumId: queued.id, genreId: electronic.id },
      { albumId: pending.id, genreId: electronic.id },
      { albumId: hidden.id, genreId: unused.id },
    ]);
    await db.insert(listenEvents).values([
      { albumId: reviewed.id, listenedAt: new Date("2024-12-31T23:00:00Z"), source: "manual" },
      { albumId: reviewed.id, listenedAt: new Date("2025-02-01T00:00:00Z"), source: "spotify" },
      { albumId: reviewed.id, listenedAt: new Date("2025-02-01T18:00:00Z"), source: "spotify" },
      { albumId: pending.id, listenedAt: new Date("2025-03-01T01:00:00Z"), source: "manual" },
      { albumId: hidden.id, listenedAt: new Date("2026-01-01T00:00:00Z"), source: "manual" },
      { albumId: inProgress.id, listenedAt: new Date("2026-01-01T00:00:00Z"), source: "manual" },
      { albumId: queued.id, listenedAt: new Date("2026-01-01T00:00:00Z"), source: "manual" },
    ]);
    return { reviewed, pending, queued, hidden };
  }

  it("searches title, artist and genre with typos and groups queued content after listened content", async () => {
    await seed();
    const query = async (params: string) => (await catalog(request("/catalog?" + params))).json();
    const defaultResult = await query("");
    expect(defaultResult).toMatchObject({ total: 2, page: 1, limit: 25 });
    expect(defaultResult.albums.map(({ slug }: { slug: string }) => slug)).toEqual(["new-ep", "ok-computer"]);
    for (const q of ["Radih ead", "electronc", "OK+Compter"]) {
      const result = await query("q=" + q);
      expect(result.albums).toEqual(expect.arrayContaining([expect.objectContaining({ slug: "ok-computer" })]));
      expect(result.albums.some(({ slug }: { slug: string }) => ["secret", "in-progress"].includes(slug))).toBe(false);
    }
    const result = await query("q=radih ead&sort=title");
    expect(result.albums.map(({ status }: { status: string }) => status)).toEqual(["reviewed", "listen_to"]);
    expect(await query("q=x")).toMatchObject({ total: 2 });
    expect(await query("includeListenTo=true&limit=1&page=3")).toMatchObject({
      total: 3, albums: [{ slug: "kid-a", lastfmPlaycount: "9007199254740993", status: "listen_to" }],
    });
  });

  it("uses the album timestamp for facet bounds only when it has no listen events", async () => {
    const { reviewed } = await seed();
    const { db } = getDatabase();
    await db.update(albums).set({ lastListenedAt: new Date("2030-01-01") }).where(eq(albums.id, reviewed.id));
    await db.insert(albums).values({
      slug: "fallback", title: "Fallback", status: "reviewed", lastListenedAt: new Date("2027-01-01"),
    });
    expect(await (await facets()).json()).toMatchObject({
      bounds: { minListenedAt: "2024-12-31T23:00:00.000Z", maxListenedAt: "2027-01-01T00:00:00.000Z" },
    });
  });

  it("combines facets, applies boundary dates, and orders album detail tracks and history", async () => {
    const { reviewed } = await seed();
    const result = await catalog(request("/catalog?artist=broadcast,missing&artist=other&genre=missing,alt-rock" +
      "&releaseType=album&releaseYearMin=1997&releaseYearMax=1997&ratingMin=90&ratingMax=100" +
      "&explicit=true&unreleased=false&listenedFrom=2025-02-01&listenedTo=2025-02-01&sort=oldest"));
    expect(await result.json()).toMatchObject({ total: 1, albums: [{ slug: "ok-computer" }] });
    const resultFor = async (query: string) => (await catalog(request("/catalog?" + query))).json();
    expect(await resultFor("releaseFrom=1997&releaseTo=1997-05-21&listenedFrom=2024-01-01&listenedTo=2024-12-31"))
      .toMatchObject({ total: 1, albums: [{ slug: "ok-computer" }] });
    expect(await resultFor("releaseFrom=1997&releaseTo=1997-05-20")).toMatchObject({ total: 0 });
    expect(await resultFor("releaseFrom=2024&releaseTo=2024")).toMatchObject({ total: 1, albums: [{ slug: "new-ep" }] });
    expect(await resultFor("releaseYearFrom=1997&releaseYearTo=1997")).toMatchObject({ total: 1 });
    expect(await resultFor("listenedFrom=2025-01-01&listenedTo=2025-01-31")).toMatchObject({ total: 0 });
    const facetPayload = await (await facets()).json();
    expect(facetPayload).toMatchObject({
      releaseTypes: ["album", "ep"], counts: { listened: 2, listenTo: 1 },
      bounds: {
        minRating: 95, maxRating: 95, minReleaseYear: 1997, maxReleaseYear: 2024,
        minListenedAt: "2024-12-31T23:00:00.000Z", maxListenedAt: "2026-01-01T00:00:00.000Z",
      },
    });
    expect(facetPayload.artists.map(({ slug }: { slug: string }) => slug)).toEqual(["broadcast", "radiohead"]);
    expect(facetPayload.genres.map(({ slug }: { slug: string }) => slug)).toEqual(["alt-rock", "electronic"]);

    await db.insert(tracks).values([
      { albumId: reviewed.id, discNumber: 2, trackNumber: 1, title: "Disc two" },
      { albumId: reviewed.id, discNumber: 1, trackNumber: 2, title: "Second", highlight: true, spotifyLiked: true },
      { albumId: reviewed.id, discNumber: 1, trackNumber: 1, title: "First" },
    ]);
    expect(await (await albumDetail(request("/albums/ok-computer"), slugContext("ok-computer"))).json()).toMatchObject({
      notes: "Notes", reviewBody: "Review", likeCount: 0, visitorLiked: false,
      tracks: [{ title: "First", spotifyLiked: false }, { title: "Second", highlight: true, spotifyLiked: true }, { title: "Disc two" }],
      artists: [{ slug: "radiohead" }, { slug: "broadcast", role: "featured" }],
      genres: [{ slug: "alt-rock" }, { slug: "electronic" }],
      listenEvents: [
        { listenedAt: "2025-02-01T18:00:00.000Z" }, { listenedAt: "2025-02-01T00:00:00.000Z" },
        { listenedAt: "2024-12-31T23:00:00.000Z" },
      ],
    });
    for (const slug of ["secret", "in-progress", "absent"]) {
      expect((await albumDetail(request("/albums/" + slug), slugContext(slug))).status).toBe(404);
    }
  });

  it("aggregates visible taxonomy and draws from the full ranked queue", async () => {
    await seed();
    expect(await (await artistIndex()).json()).toMatchObject({
      artists: [{ slug: "broadcast", albumCount: 2, avgRating: 95 }, { slug: "radiohead", albumCount: 2, avgRating: 95 }],
    });
    expect(await (await genreIndex()).json()).toMatchObject({
      genres: [{ slug: "alt-rock", albumCount: 1 }, { slug: "electronic", albumCount: 3 }],
    });
    expect(await (await queue()).json()).toMatchObject({
      albums: [{ slug: "kid-a", lastfmPlaycount: "9007199254740993", artists: [{ slug: "radiohead" }], genres: [{ slug: "electronic" }] }],
    });
    await db.insert(albums).values(Array.from({ length: 11 }, (_, n) => ({
      title: `Queue ${n}`, slug: `queue-${n}`, lastfmPlaycount: n ? BigInt(n) : null,
    })));
    await db.insert(albums).values({ title: "Hidden queued", slug: "hidden-queued", hidden: true, lastfmPlaycount: 9_999n });
    const draw = vi.spyOn(Math, "random").mockReturnValueOnce(0.3).mockReturnValue(0.999);
    expect(await (await pickAlbum(request("/listen-to/random?popularityFocus=100"))).json()).toMatchObject({
      album: { slug: "kid-a" }, poolSize: 12, totalQueued: 12, popularityFocus: 100,
    });
    expect(await (await pickAlbum(request("/listen-to/random"))).json()).toMatchObject({
      album: { slug: "queue-0", lastfmPlaycount: null }, poolSize: 12, totalQueued: 12, popularityFocus: 0,
    });
    draw.mockRestore();
    await db.delete(albums).where(eq(albums.status, "listen_to"));
    expect(await (await pickAlbum(request("/listen-to/random"))).json()).toEqual({
      album: null, poolSize: 0, totalQueued: 0, popularityFocus: 0,
    });
  });

  it("returns page bounds and fresh queue counts", async () => {
    await seed();
    const [second] = await db.insert(albums).values({ title: "Second queued", slug: "second-queued" }).returning();
    const page = async (params: string) => (await queue(request("/listen-to?" + params))).json();
    expect(await page("page=1&limit=1")).toMatchObject({
      albums: [{ slug: "kid-a" }], page: 1, limit: 1, total: 2, hasMore: true,
    });
    expect(await page("page=2&pageSize=1")).toMatchObject({
      albums: [{ slug: "second-queued" }], page: 2, limit: 1, total: 2, hasMore: false,
    });
    await db.delete(albums).where(eq(albums.id, second.id));
    expect(await page("page=2&limit=1")).toEqual({ albums: [], page: 2, limit: 1, total: 1, hasMore: false });
    expect(await page("page=10000&limit=100")).toEqual({ albums: [], page: 10000, limit: 100, total: 1, hasMore: false });
  });

  it("paginates the queue without query parameters", async () => {
    const queueSize = 50;
    await db.insert(albums).values(Array.from({ length: queueSize }, (_, index) => ({
      slug: `default-queue-${index}`, title: `Queue ${index}`, lastfmPlaycount: BigInt(queueSize - index),
    })));

    const first = await (await queue(request("/listen-to"))).json();
    expect(first).toMatchObject({ page: 1, limit: 48, total: queueSize, hasMore: true });
    expect(first.albums).toHaveLength(48);
    expect(await (await queue(request("/listen-to?page=2"))).json()).toMatchObject({
      albums: [{ slug: "default-queue-48" }, { slug: "default-queue-49" }], page: 2, limit: 48, total: queueSize, hasMore: false,
    });
  });

  it("finds a nearby queued record below the first 100 reviewed matches", async () => {
    const strong = [1, ...Array<number>(383).fill(0)];
    const weak = [0.1, 1, ...Array<number>(382).fill(0)];
    const strongAudio = [1, ...Array<number>(1279).fill(0)];
    const weakAudio = [0.5, Math.sqrt(0.75), ...Array<number>(1278).fill(0)];
    const [source] = await db.insert(albums).values({
      title: "Source", slug: "source", status: "reviewed", metadataVec: strong, effnetVec: strongAudio,
    }).returning();
    await db.insert(albums).values(Array.from({ length: 101 }, (_, index) => ({
      slug: `reviewed-${index}`, title: "Reviewed", status: "reviewed" as const, metadataVec: strong,
    })));
    await db.insert(albums).values([
      { slug: "near-queue", title: "Queue", metadataVec: weak, effnetVec: weakAudio },
      { slug: "hidden-queue", title: "Hidden queue", metadataVec: strong, hidden: true },
      { slug: "unembedded-queue", title: "Unembedded queue" },
    ]);
    const response = await queue(request(`/listen-to?nearAlbumId=${source.id}&mode=metadata`));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      matches: [{ album: { slug: "near-queue", status: "listen_to" }, similarity: expect.closeTo(0.1, 2) }],
    });
    expect(await (await queue(request(`/listen-to?nearAlbumId=${source.id}`))).json()).toMatchObject({
      matches: [{ album: { slug: "near-queue" }, similarity: expect.closeTo(0.42, 2) }],
    });
    expect((await queue(request(`/listen-to?nearAlbumId=${randomUUID()}`))).status).toBe(404);
  });

  it("adds a discovered release once, enqueues jobs, and makes the Spotify save retryable", async () => {
    const { reviewed } = await seed();
    const [discovery] = await db.insert(externalDiscoveryCache).values({
      sourceAlbumId: reviewed.id, externalKey: "release", provider: "lastfm",
      title: "Discovery Release", artistName: "Discovery Artist", coverUrl: "https://example.test/cover.jpg",
      externalUrl: "https://www.last.fm/music/Discovery+Artist/Discovery+Release",
    }).returning();
    auth.signedIn = true;
    librarySave.mockReset();
    const discoveryId = discovery.id;
    const spotifyId = "01abcdefghijklmnopqrst";
    expect((await addDiscovery(addRequest({ discoveryId, saveToSpotify: true }))).status).toBe(400);
    expect((await addDiscovery(addRequest({ discoveryId: randomUUID() }))).status).toBe(404);
    const conflictingId = "02abcdefghijklmnopqrst";
    await db.update(albums).set({ spotifyId: conflictingId }).where(eq(albums.id, reviewed.id));
    expect((await addDiscovery(addRequest({ discoveryId, spotifyId: conflictingId, saveToSpotify: true }))).status).toBe(409);
    expect(librarySave).not.toHaveBeenCalled();
    expect(await db.$count(albums)).toBe(5);
    expect(await db.$count(jobs)).toBe(0);
    librarySave.mockRejectedValueOnce(new SpotifyError("Spotify unavailable.", 503)).mockResolvedValueOnce(undefined);
    const first = await (await addDiscovery(addRequest({ discoveryId, spotifyId, saveToSpotify: true }))).json();
    expect(first).toMatchObject({
      album: { status: "listen_to", slug: "discovery-release", spotifyId }, created: true,
      spotifySaved: false, spotifyError: "Spotify unavailable.",
    });
    const second = await (await addDiscovery(addRequest({ discoveryId, saveToSpotify: true }))).json();
    expect(second).toMatchObject({ album: { id: first.album.id }, created: false, spotifySaved: true });
    expect(librarySave).toHaveBeenCalledTimes(2);
    expect(librarySave).toHaveBeenCalledWith([spotifyId]);
    expect(await db.select({ type: jobs.type, payload: jobs.payload }).from(jobs).orderBy(jobs.type)).toEqual([
      { type: "embed_audio", payload: { albumId: first.album.id } },
      { type: "enrich_album", payload: { albumId: first.album.id } },
      { type: "recompute_metadata_vec", payload: { albumId: first.album.id } },
    ]);
    expect(await (await queue()).json()).toMatchObject({
      albums: expect.arrayContaining([expect.objectContaining({
        id: first.album.id, artists: [expect.objectContaining({ slug: "discovery-artist" })],
      })]),
    });
  });

  it("scopes stats to UTC listen years and counts multiple listens without multiplying ratings", async () => {
    await seed();
    const all = await (await stats(request("/stats?year=all"))).json();
    expect(all).toMatchObject({
      availableYears: [2025, 2024],
      summary: { totalAlbums: 2, totalListens: 4, totalHours: 3.5, avgRating: 95, favoritesCount: 1, pendingReviewCount: 1 },
      ratingDistribution: [{ rating: 95, albumCount: 1 }],
      topArtists: [{ slug: "broadcast", albumCount: 2, listenCount: 4 }, { slug: "radiohead", albumCount: 1, listenCount: 3 }],
      topGenres: [{ slug: "electronic", albumCount: 2, listenCount: 4 }, { slug: "alt-rock", albumCount: 1, listenCount: 3 }],
      releaseDecades: [{ decade: 1990, albumCount: 1 }, { decade: 2020, albumCount: 1 }],
      recentEvents: [
        { album: { slug: "new-ep" } }, { album: { slug: "ok-computer" } },
        { album: { slug: "ok-computer" } }, { album: { slug: "ok-computer" } },
      ],
    });
    expect(all.monthlyCadence).toEqual([
      { month: "2024-12", albums: 1, listens: 1 }, { month: "2025-02", albums: 1, listens: 2 },
      { month: "2025-03", albums: 1, listens: 1 },
    ]);
    const year = await (await stats(request("/stats?year=2025"))).json();
    expect(year.summary).toMatchObject({ totalAlbums: 2, totalListens: 3, totalHours: 2.5 });
    expect(year.monthlyCadence).toHaveLength(12);
    expect(year.monthlyCadence.slice(0, 3)).toEqual([
      { month: "2025-01", albums: 0, listens: 0 }, { month: "2025-02", albums: 1, listens: 2 },
      { month: "2025-03", albums: 1, listens: 1 },
    ]);
    expect(await (await stats(request("/stats?year=2026"))).json()).toMatchObject({
      summary: { totalAlbums: 0, totalListens: 0, totalHours: 0, avgRating: null },
      topArtists: [], topGenres: [], recentEvents: [],
    });
  });

  it("ranks artists and genres by album count when one other record has more plays", async () => {
    await seed();
    const [record] = await db.insert(albums).values({ title: "Replay", slug: "replay", status: "reviewed" }).returning();
    const [artist] = await db.insert(artists).values({ name: "Repeat artist", slug: "repeat-artist" }).returning();
    const [genre] = await db.insert(genres).values({ name: "Repeat genre", slug: "repeat-genre" }).returning();
    await db.insert(albumArtists).values({ albumId: record.id, artistId: artist.id, position: 0 });
    await db.insert(albumGenres).values({ albumId: record.id, genreId: genre.id });
    await db.insert(listenEvents).values(Array.from({ length: 6 }, (_, day) => ({
      albumId: record.id, listenedAt: new Date(Date.UTC(2025, 4, day + 1)), source: "manual" as const,
    })));
    const result = await (await stats(request("/stats?year=all"))).json();
    expect(result.topArtists[0]).toMatchObject({ slug: "broadcast", albumCount: 2 });
    expect(result.topGenres[0]).toMatchObject({ slug: "electronic", albumCount: 2 });
  });

  it("builds a first-visit recap and counts returning-visitor relistens separately from new albums", async () => {
    const { pending, reviewed } = await seed();
    const highlightId = randomUUID();
    const highlightPreview = `/api/previews/${highlightId}.webm`;
    await db.insert(tracks).values([
      { albumId: pending.id, title: "First track", trackNumber: 1, previewUrl: "https://example.test/first.mp3" },
      { albumId: pending.id, title: "Highlight without audio", trackNumber: 2, highlight: true },
      { id: highlightId, albumId: pending.id, title: "Highlight", trackNumber: 3, highlight: true, previewUrl: highlightPreview },
      { albumId: reviewed.id, title: "Airbag", trackNumber: 1, previewUrl: "https://example.test/airbag.mp3" },
      { albumId: reviewed.id, title: "Highlight with invalid audio", trackNumber: 2, highlight: true, previewUrl: "/api/media/a.mp3" },
    ]);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2025-03-04T00:00:00Z"));
    try {
      const archive = await (await recap(request("/recap"))).json();
      expect(archive).toMatchObject({
        since: null, daysSince: 0, hasNewActivity: false, newAlbums: [], newListenCount: 0,
        archiveSummary: { totalAlbums: 2, totalArtists: 2, topGenres: [{ slug: "electronic" }, { slug: "alt-rock" }],
          favoriteAlbums: [{ slug: "ok-computer", previewUrl: "https://example.test/airbag.mp3", previewTrackTitle: "Airbag" }] },
      });
      const returning = await (await recap(request("/recap?since=2025-02-01T00:00:00Z"))).json();
      expect(returning).toMatchObject({
        since: "2025-02-01T00:00:00.000Z", daysSince: 31, hasNewActivity: true,
        newAlbums: [{ slug: "new-ep", previewUrl: highlightPreview, previewTrackTitle: "Highlight" }],
        newListenCount: 2, windowAlbumCount: 2, topGenre: { slug: "electronic", listenCount: 2 },
      });
      expect(await (await recap(request("/recap?since=2025-03-02T00:00:00Z"))).json()).toMatchObject({
        daysSince: 2, hasNewActivity: false, newAlbums: [], newListenCount: 0, windowAlbumCount: 0, topGenre: null,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("falls back to the matched catalog track's local preview for relinked live playback", async () => {
    const { reviewed } = await seed();
    const id = randomUUID();
    const previewUrl = `/api/previews/${id}.webm`;
    await db.insert(tracks).values({ id, title: "Airbag", albumId: reviewed.id, trackNumber: 1,
      spotifyId: "canonical-id", previewUrl });
    await db.insert(playbackState).values({ albumId: reviewed.id, trackSpotifyId: "playing-id", isPlaying: true });
    await db.insert(appSettings).values({ key: "live_playback", value: {
      trackSpotifyId: "playing-id", linkedTrackSpotifyId: "canonical-id", trackTitle: "Airbag", previewUrl: null,
    } });
    expect(await (await nowPlaying()).json()).toMatchObject({ isPlaying: true, track: { previewUrl } });
  });

  it("returns active linked playback and suppresses paused, stale and hidden playback", async () => {
    expect(await (await nowPlaying()).json()).toEqual({
      isPlaying: false, isAlbumListening: false, contextType: null, shuffleState: false, updatedAt: null, track: null,
    });
    const { reviewed } = await seed();
    const updatedAt = new Date();
    await db.insert(playbackState).values({
      albumId: reviewed.id, trackSpotifyId: "track-1", positionMs: 15_000, durationMs: 240_000, isPlaying: true, updatedAt,
    });
    await db.insert(appSettings).values({ key: "live_playback", value: {
      trackSpotifyId: "track-1", trackTitle: "Airbag", artistName: "Radiohead", albumTitle: "Provider album title",
      coverUrl: "https://example.test/remote.jpg", previewUrl: "https://example.test/preview.mp3",
    } });
    const active = await nowPlaying();
    expect(active.headers.get("Cache-Control")).toBe("no-store");
    expect(await active.json()).toEqual({
      isPlaying: true, isAlbumListening: false, contextType: null, shuffleState: false,
      updatedAt: updatedAt.toISOString(), track: {
        type: "track", title: "Airbag", artistName: "Radiohead", albumTitle: "OK Computer", albumSlug: "ok-computer",
        spotifyAlbumId: null, coverUrl: "/api/media/ok-computer.jpg", spotifyTrackId: "track-1",
        spotifyUrl: "https://open.spotify.com/track/track-1", previewUrl: "https://example.test/preview.mp3",
        positionMs: 15_000, durationMs: 240_000,
      },
    });
    for (const status of ["in_progress", "listen_to"] as const) {
      await db.update(albums).set({ status }).where(eq(albums.id, reviewed.id));
      const payload = await (await nowPlaying()).json();
      expect(payload.track).toEqual({
        type: "track", title: "Airbag", artistName: "Radiohead", albumTitle: "OK Computer", albumSlug: null,
        spotifyAlbumId: null, coverUrl: "/api/media/ok-computer.jpg", spotifyTrackId: "track-1",
        spotifyUrl: "https://open.spotify.com/track/track-1", previewUrl: "https://example.test/preview.mp3",
        positionMs: 15_000, durationMs: 240_000,
      });
    }
    await db.update(playbackState).set({ isPlaying: false });
    expect(await (await nowPlaying()).json()).toMatchObject({ isPlaying: false, track: null });
    await db.update(playbackState).set({ isPlaying: true, updatedAt: new Date(Date.now() - 120_000) });
    expect(await (await nowPlaying()).json()).toMatchObject({ isPlaying: false, track: null });
    await db.update(playbackState).set({ updatedAt: new Date() });
    await db.update(albums).set({ hidden: true }).where(eq(albums.id, reviewed.id));
    expect(await (await nowPlaying()).json()).toMatchObject({ isPlaying: false, track: null });
  });

  it("returns a Spotify episode URL for podcast playback without an external URL", async () => {
    await pollSpotifyPlayback(db, { getCurrentlyPlaying: async () => ({
      is_playing: true, progress_ms: 15_000, item: {
        type: "episode", id: "episode-1", name: "Side B", duration_ms: 240_000,
        images: [], show: { name: "Vinyl Radio", publisher: "Albumlog" },
      },
    }) }, vi.fn());
    expect(await (await nowPlaying()).json()).toMatchObject({
      isPlaying: true, isAlbumListening: false, track: {
        type: "episode", title: "Side B", albumTitle: "Vinyl Radio", artistName: "Albumlog", albumSlug: null,
        spotifyUrl: "https://open.spotify.com/episode/episode-1",
      },
    });
  });

  it("builds genre & artist atlases and details without leaking hidden/in_progress albums or cached similarity", async () => {
    const [aPub, aOther, aHidden, aProg] = await db.insert(albums).values([
      { slug: "pub-1", title: "Public One", status: "reviewed", rating: 90, releaseYear: 2020 },
      { slug: "pub-2", title: "Public Two", status: "listen_to", releaseYear: 2022 },
      { slug: "hid-1", title: "Hidden Secret", status: "reviewed", rating: 99, hidden: true, releaseYear: 2023 },
      { slug: "prog-1", title: "In Progress", status: "in_progress", releaseYear: 2024 },
    ]).returning();
    const [ar1, ar2] = await db.insert(artists).values([
      { slug: "artist-one", name: "Artist One" },
      { slug: "artist-two", name: "Artist Two" },
    ]).returning();
    const [g1, g2, g3, gHidden] = await db.insert(genres).values([
      { slug: "g-one", name: "Genre One" },
      { slug: "g-two", name: "Genre Two" },
      { slug: "g-three", name: "Genre Three" },
      { slug: "g-hidden", name: "Hidden Genre" },
    ]).returning();

    await db.insert(albumArtists).values([
      { albumId: aPub.id, artistId: ar1.id, position: 0 },
      { albumId: aHidden.id, artistId: ar1.id, position: 0 },
      { albumId: aOther.id, artistId: ar2.id, position: 0 },
      { albumId: aProg.id, artistId: ar2.id, position: 0 },
    ]);
    await db.insert(albumGenres).values([
      { albumId: aPub.id, genreId: g1.id },
      { albumId: aPub.id, genreId: g2.id },
      { albumId: aPub.id, genreId: g3.id },
      { albumId: aHidden.id, genreId: gHidden.id },
      { albumId: aOther.id, genreId: g1.id },
    ]);
    // Insert a high-score stale cached edge involving the hidden album AND a lower public edge.
    await db.insert(albumSimilarityEdges).values([
      {
        sourceAlbumId: aHidden.id, targetAlbumId: aOther.id, mode: "hybrid", includeHidden: false, rank: 1, score: 0.98,
        scores: { hybrid: 0.98, metadata: 0.98, effnet: null, clap: null },
      },
      {
        sourceAlbumId: aPub.id, targetAlbumId: aProg.id, mode: "hybrid", includeHidden: false, rank: 2, score: 0.95,
        scores: { hybrid: 0.95, metadata: 0.95, effnet: null, clap: null },
      },
      {
        sourceAlbumId: aPub.id, targetAlbumId: aOther.id, mode: "hybrid", includeHidden: false, rank: 3, score: 0.62,
        scores: { hybrid: 0.62, metadata: 0.62, effnet: null, clap: null },
      },
    ]);

    const gAtlas = await getPublicGenresAtlas();
    expect(gAtlas.genres.map((g) => g.slug)).not.toContain("g-hidden");
    expect(gAtlas.edges.length).toBeGreaterThan(0);
    for (const g of gAtlas.genres) {
      expect(Number.isFinite(g.x) && Number.isFinite(g.y)).toBe(true);
    }

    const gDetailRes = await genreDetail(request("/genres/g-one"), slugContext("g-one"));
    expect(gDetailRes.status).toBe(200);
    const gDetailBody = await gDetailRes.json();
    expect(gDetailBody.genre.albumCount).toBe(2);
    expect(gDetailBody.relatedGenres.map((r: { slug: string }) => r.slug)).toContain("g-two");
    expect((await genreDetail(request("/genres/g-hidden"), slugContext("g-hidden"))).status).toBe(404);

    const aAtlas = await getPublicArtistsAtlas();
    for (const a of aAtlas.artists) {
      expect(Number.isFinite(a.x) && Number.isFinite(a.y)).toBe(true);
    }
    const artistOne = aAtlas.artists.find((a) => a.slug === "artist-one")!;
    // Display badges stay capped at 2, while full genreSlugs keeps all 3 public genres for filtering.
    expect(artistOne.genres).toHaveLength(2);
    expect(artistOne.genreSlugs).toEqual(expect.arrayContaining(["g-one", "g-two", "g-three"]));
    expect(artistOne.genreSlugs).not.toContain("g-hidden");
    expect(aAtlas.allGenres.map((g) => g.slug)).toEqual(expect.arrayContaining(["g-one", "g-two", "g-three"]));
    // Cached similarity MUST use only the public-to-public 0.62 edge, ignoring hidden (0.98) & in_progress (0.95).
    expect(aAtlas.edges).toHaveLength(1);
    expect(aAtlas.edges[0].similarity).toBeCloseTo(0.62, 4);

    const aDetailRes = await artistDetail(request("/artists/artist-one"), slugContext("artist-one"));
    expect(aDetailRes.status).toBe(200);
    const aDetailBody = await aDetailRes.json();
    expect(aDetailBody.albums.map((a: { slug: string }) => a.slug)).toEqual(["pub-1"]);
    expect(aDetailBody.relatedArtists).toHaveLength(1);
    expect(aDetailBody.relatedArtists[0].similarity).toBeCloseTo(0.62, 4);
    // Reverse direction must also surface artist-one on artist-two's dossier, ignoring hidden 0.98 edge.
    const aDetailTwoRes = await artistDetail(request("/artists/artist-two"), slugContext("artist-two"));
    expect(aDetailTwoRes.status).toBe(200);
    const aDetailTwoBody = await aDetailTwoRes.json();
    expect(aDetailTwoBody.relatedArtists).toHaveLength(1);
    expect(aDetailTwoBody.relatedArtists[0].slug).toBe("artist-one");
    expect(aDetailTwoBody.relatedArtists[0].similarity).toBeCloseTo(0.62, 4);
    expect((await artistDetail(request("/artists/missing"), slugContext("missing"))).status).toBe(404);
  });

  it("invalidates discovery caches when an older-xmin hide transaction commits after a newer unrelated edit", async () => {
    const [aSecret, aOther] = await db.insert(albums).values([
      { slug: "mvcc-secret", title: "Secret Record", status: "reviewed", rating: 88, releaseYear: 2021 },
      { slug: "mvcc-other", title: "Other Record", status: "reviewed", rating: 80, releaseYear: 2020 },
    ]).returning();
    const [arSecret, arOther] = await db.insert(artists).values([
      { slug: "mvcc-artist-secret", name: "MVCC Secret Artist" },
      { slug: "mvcc-artist-other", name: "MVCC Other Artist" },
    ]).returning();
    const [gSecret, gOther] = await db.insert(genres).values([
      { slug: "mvcc-genre-secret", name: "MVCC Secret Genre" },
      { slug: "mvcc-genre-other", name: "MVCC Other Genre" },
    ]).returning();
    await db.insert(albumArtists).values([
      { albumId: aSecret.id, artistId: arSecret.id, position: 0 },
      { albumId: aOther.id, artistId: arOther.id, position: 0 },
    ]);
    await db.insert(albumGenres).values([
      { albumId: aSecret.id, genreId: gSecret.id },
      { albumId: aOther.id, genreId: gOther.id },
    ]);

    // Begin tx1 (gets lower xid) and hide aSecret, but keep tx1 uncommitted.
    const { pool } = getDatabase();
    const client1 = await pool.connect();
    try {
      await client1.query("BEGIN");
      await client1.query("UPDATE albums SET hidden = true WHERE id = $1", [aSecret.id]);

      // Commit tx2 (higher xid) editing an unrelated album so max(xmin) advances past tx1.
      await db.update(albums).set({ title: "Other Record Edited" }).where(eq(albums.id, aOther.id));

      // Warm all three discovery caches while tx1 is still uncommitted (aSecret is still visible).
      const beforeBrowse = await getPublicArtistsBrowse();
      const beforeMap = await getPublicArtistsMap();
      const beforeGenres = await getPublicGenresAtlas();
      expect(beforeBrowse.artists.map((a) => a.slug)).toContain("mvcc-artist-secret");
      expect(beforeMap.nodes.map((n) => n.id)).toContain(arSecret.id);
      expect(beforeGenres.genres.map((g) => g.slug)).toContain("mvcc-genre-secret");

      // Now commit tx1 (whose xmin is smaller than tx2's xmin!).
      await client1.query("COMMIT");

      // Caches MUST immediately invalidate and exclude all data tied exclusively to the hidden album.
      const afterBrowse = await getPublicArtistsBrowse();
      const afterMap = await getPublicArtistsMap();
      const afterGenres = await getPublicGenresAtlas();
      expect(afterBrowse.artists.map((a) => a.slug)).not.toContain("mvcc-artist-secret");
      expect(afterMap.nodes.map((n) => n.id)).not.toContain(arSecret.id);
      expect(afterGenres.genres.map((g) => g.slug)).not.toContain("mvcc-genre-secret");

      const mapRes = await artistIndex(request("/api/artists?view=map"));
      expect(mapRes.status).toBe(200);
      expect(mapRes.headers.get("cache-control")).toBe("no-store");
    } finally {
      await client1.query("ROLLBACK").catch(() => undefined);
      client1.release();
    }
  });

  it("excludes artists and genres tied only to hidden albums from lean SSR initial facets", async () => {
    const [hiddenRecord, visibleRecord] = await db.insert(albums).values([
      { slug: "secret-only", title: "Secret Only", status: "reviewed", hidden: true },
      { slug: "public-only", title: "Public Only", status: "reviewed", hidden: false },
    ]).returning();
    const [secretArtist, publicArtist] = await db.insert(artists).values([
      { slug: "secret-artist-ssr", name: "Secret Artist SSR" },
      { slug: "public-artist-ssr", name: "Public Artist SSR" },
    ]).returning();
    const [secretGenre, publicGenre] = await db.insert(genres).values([
      { slug: "secret-genre-ssr", name: "Secret Genre SSR" },
      { slug: "public-genre-ssr", name: "Public Genre SSR" },
    ]).returning();
    await db.insert(albumArtists).values([
      { albumId: hiddenRecord.id, artistId: secretArtist.id, position: 0 },
      { albumId: visibleRecord.id, artistId: publicArtist.id, position: 0 },
    ]);
    await db.insert(albumGenres).values([
      { albumId: hiddenRecord.id, genreId: secretGenre.id },
      { albumId: visibleRecord.id, genreId: publicGenre.id },
    ]);

    const lean = await getInitialCatalogFacets(
      ["secret-artist-ssr", "public-artist-ssr"],
      ["secret-genre-ssr", "public-genre-ssr"],
    );
    expect(lean.artists).toEqual([{ slug: "public-artist-ssr", name: "Public Artist SSR" }]);
    expect(lean.genres).toEqual([{ slug: "public-genre-ssr", name: "Public Genre SSR" }]);
  });
});
