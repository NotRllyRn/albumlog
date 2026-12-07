import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GET as reportRoute } from "@/app/api/admin/liked-unlogged/route";
import { POST as dismissRoute } from "@/app/api/admin/liked-unlogged/dismiss/route";
import { POST as publishRoute } from "@/app/api/admin/liked-unlogged/publish/route";
import { POST as syncRoute } from "@/app/api/admin/liked-unlogged/sync/route";
import { getDatabase } from "@/db";
import { albumArtists, albums, appSettings, artists, jobs, listenEvents, tracks } from "@/db/schema";
import { likedAlbumsCacheKey, likedTracksSyncKey, syncLikedTracks } from "@/lib/liked-tracks";
import { SpotifyClient, type SpotifyAlbum, type SpotifySavedTracksPage } from "@/lib/spotify";

import {
  getLikedUnloggedReport, likedUnloggedPublishInput, normalizeBaseAlbumTitle,
  publishLikedUnloggedAlbum, setLikedUnloggedDismissed,
} from "./liked-unlogged";

const { session } = vi.hoisted(() => ({ session: { signedIn: false } }));
vi.mock("@/lib/auth", async (importOriginal) => {
  const auth = await importOriginal<typeof import("@/lib/auth")>();
  return {
    ...auth,
    requireAdminApi: async () => session.signedIn ? null : auth.adminJson({ error: "Authentication required." }, 401),
  };
});

const dbUrl = process.env.ALBUMLOG_TEST_LIKED_UNLOGGED_DATABASE_URL;
const albumId = "A".repeat(22);
const otherId = "B".repeat(22);
const thirdId = "C".repeat(22);
const newest = "2026-12-04T12:20:00Z";
const middle = "2026-12-03T23:10:00-02:00";
const oldest = "2026-12-01T08:00:00Z";
const sourceAlbum = {
  id: albumId, name: "Moon Safari (Expanded Edition)", album_type: "album", total_tracks: 3,
  release_date: "1998-01-16", artists: [{ id: "spotify-air", name: "Air" }],
  images: [{ url: "https://i.scdn.co/image/moon" }], external_urls: { spotify: `https://open.spotify.com/album/${albumId}` },
} as const;
const origin = "http://albumlog.test";

function saved(
  name: string, id: string | null, added_at: string,
  album?: NonNullable<NonNullable<SpotifySavedTracksPage["items"][number]["track"]>["album"]>,
) {
  return { added_at, track: { name, id, artists: [...sourceAlbum.artists], album: album ?? {
    ...sourceAlbum, artists: [...sourceAlbum.artists], images: [...sourceAlbum.images],
  } } };
}

function page(items: SpotifySavedTracksPage["items"]): SpotifySavedTracksPage {
  return { items, total: items.length, offset: 0, next: null };
}

function fullAlbum(id = albumId): SpotifyAlbum {
  return {
    ...sourceAlbum, id, artists: [...sourceAlbum.artists], images: [...sourceAlbum.images],
    tracks: ["La femme d'argent", "Sexy Boy", "All I Need"].map((name, index) => ({
      type: "track", id: `track-${index}`, name, duration_ms: 180_000, disc_number: 1, track_number: index + 1,
      explicit: false, artists: [...sourceAlbum.artists],
    })),
  };
}

function request(path = "", body?: unknown, requestOrigin = origin, method = path ? "POST" : "GET") {
  return new Request(`${origin}/api/admin/liked-unlogged${path}`, {
    method,
    headers: { Origin: requestOrigin, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

beforeEach(() => {
  session.signedIn = false;
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("liked unlogged input and access", () => {
  it.each([
    ["Moon Safari (Deluxe Edition)", "moon safari"],
    [" Moon  Safari [2012 REMASTERED] - Expanded Edition ", "moon safari"],
    ["Moon Safari – 20th Anniversary Edition (Explicit)", "moon safari"],
    ["Moon Safari: With Bonus Tracks", "moon safari"],
    ["(What's the Story) Morning Glory?", "(what's the story) morning glory?"],
    ["Tender: A Soundtrack", "tender: a soundtrack"],
    ["C++", "c++"],
  ])("normalizes %s", (title, expected) => {
    expect(normalizeBaseAlbumTitle(title)).toBe(expected);
  });

  it("accepts ISO dates, offset timestamps, and rating endpoints", () => {
    expect(likedUnloggedPublishInput.parse({ spotifyId: albumId, listenedAt: "2024-02-29", rating: 0 }))
      .toMatchObject({ status: "pending_review", rating: 0 });
    expect(likedUnloggedPublishInput.parse({ spotifyId: albumId, listenedAt: middle, status: "reviewed", rating: 100 }))
      .toMatchObject({ status: "reviewed", rating: 100 });
  });

  it("guards the report and every mutation, including JSON and value validation", async () => {
    const routes = [
      () => reportRoute(request()),
      () => syncRoute(request("/sync")),
      () => publishRoute(request("/publish", {})),
      () => dismissRoute(request("/dismiss", {})),
    ];
    for (const run of routes) expect((await run()).status).toBe(401);
    session.signedIn = true;
    const cross = "https://elsewhere.test";
    for (const response of [
      await reportRoute(request("", undefined, cross)),
      await syncRoute(request("/sync", undefined, cross)),
      await publishRoute(request("/publish", {}, cross)),
      await dismissRoute(request("/dismiss", {}, cross)),
    ]) expect(response.status).toBe(403);
    const textBody = new Request(`${origin}/api/admin/liked-unlogged/publish`, {
      method: "POST", headers: { Origin: origin, "Content-Type": "text/plain" }, body: "{}",
    });
    expect((await publishRoute(textBody)).status).toBe(415);
    for (const invalid of [
      { spotifyId: "bad" }, { listenedAt: "2026-02-29" }, { listenedAt: "2026-12-01T10:00" },
      { status: "listen_to" }, { rating: 101 }, { rating: 81.5 },
    ]) {
      expect((await publishRoute(request("/publish", { spotifyId: albumId, listenedAt: newest, ...invalid }))).status).toBe(400);
    }
    expect((await dismissRoute(request("/dismiss", { spotifyId: albumId, dismissed: "yes" }))).status).toBe(400);
  });
});

// Use a dedicated migrated PostgreSQL database for this suite.
describe.skipIf(!dbUrl)("liked unlogged review", () => {
  let database: ReturnType<typeof getDatabase>;
  const spotify = { getAlbum: vi.fn<SpotifyClient["getAlbum"]>(), getSavedTracks: vi.fn<SpotifyClient["getSavedTracks"]>() };

  beforeEach(async () => {
    vi.stubEnv("DATABASE_URL", dbUrl);
    database = getDatabase();
    await database.db.execute(sql`truncate albums, artists, app_settings, jobs restart identity cascade`);
    spotify.getAlbum.mockReset();
    spotify.getSavedTracks.mockReset();
  });

  afterAll(async () => {
    await database.pool.end();
  });

  async function scan(items: SpotifySavedTracksPage["items"], forceFull = false) {
    spotify.getSavedTracks.mockResolvedValueOnce(page(items));
    return syncLikedTracks(database.db, spotify, { requestDelayMs: 0, forceFull });
  }

  it("backfills an existing sync, merges incremental likes, and replaces the cache on a full scan", async () => {
    const { db } = database;
    await db.insert(appSettings).values({
      key: likedTracksSyncKey, value: { lastAddedAt: newest, lastFullSyncAt: new Date().toISOString(), total: 1 },
    });
    const previous = saved("Track one", "one", oldest);
    const noId = saved("Local track", null, oldest);
    const single = saved("Single", "single", oldest, { id: otherId, name: "Single", album_type: "single" });
    await expect(scan([previous, noId, noId, single])).resolves.toMatchObject({ full: true, total: 4 });
    const [cache] = await db.select().from(appSettings).where(eq(appSettings.key, likedAlbumsCacheKey));
    expect(cache.value).toMatchObject({
      [albumId]: {
        spotifyId: albumId, title: sourceAlbum.name, artistNames: ["Air"], artistSpotifyIds: ["spotify-air"],
        albumType: "album", totalTracks: 3, coverUrl: sourceAlbum.images[0].url, releaseDate: "1998-01-16",
        spotifyUrl: sourceAlbum.external_urls.spotify,
        likedTracks: [
          { spotifyId: "one", title: "Track one", addedAt: oldest },
          { spotifyId: null, title: "Local track", addedAt: oldest },
        ],
      },
      [otherId]: { albumType: "single", title: "Single" },
    });
    await expect(scan([
      saved("Track one", "one", newest), saved("Track two", "two", newest), previous, noId, single,
    ])).resolves.toMatchObject({ full: false, total: 5 });
    const report = await getLikedUnloggedReport(db);
    expect(report.items.find(({ spotifyId }) => spotifyId === albumId)?.likedTracks).toEqual([
      { spotifyId: "one", title: "Track one", addedAt: newest },
      { spotifyId: null, title: "Local track", addedAt: oldest },
      { spotifyId: "two", title: "Track two", addedAt: newest },
    ]);
    expect(report.lastSyncAt).toEqual(expect.any(String));
    expect(spotify.getSavedTracks.mock.calls).toEqual([[50, 0], [50, 0]]);

    await scan([single], true);
    expect((await getLikedUnloggedReport(db)).items.map(({ spotifyId }) => spotifyId)).toEqual([otherId]);
  });

  it("groups every UTC date and finds every artist release plus title and MusicBrainz matches", async () => {
    const { db } = database;
    const mbid = "184ed71b-8a36-4c72-82ce-339ab6b96bd2";
    const [airById, airByName] = await db.insert(artists).values([
      { slug: "alias", name: "New artist name", spotifyId: "spotify-air" },
      { slug: "air", name: "  ＡＩＲ " },
    ]).returning();
    const [queue, titleMatch, other, mbidMatch, exact, exactProgress, exactPending] = await db.insert(albums).values([
      { title: sourceAlbum.name, slug: "queued", spotifyId: albumId, coverPath: "covered.webp", mbid },
      { title: "Moon Safari [Remastered]", slug: "logged", status: "reviewed", releaseYear: 1998, rating: 93 },
      { title: "Talkie Walkie", slug: "other", status: "in_progress" },
      { title: "Morning Safari", slug: "mbid", status: "pending_review", mbid: mbid.toUpperCase() },
      { title: "Exact", slug: "exact", spotifyId: otherId, status: "reviewed" },
      { title: "Exact in progress", slug: "exact-in-progress", spotifyId: thirdId, status: "in_progress" },
      { title: "Exact pending", slug: "exact-pending", spotifyId: "D".repeat(22), status: "pending_review" },
    ]).returning();
    await db.insert(albumArtists).values([
      { albumId: titleMatch.id, artistId: airById.id, position: 0 },
      { albumId: titleMatch.id, artistId: airByName.id, position: 1 },
      { albumId: other.id, artistId: airByName.id, position: 0 },
      { albumId: exact.id, artistId: airByName.id, position: 0 },
      { albumId: exactProgress.id, artistId: airByName.id, position: 0 },
      { albumId: exactPending.id, artistId: airByName.id, position: 0 },
    ]);
    await scan([
      saved("First", "track-0", newest),
      saved("Second", "track-1", middle),
      saved("Middle day", "track-middle-day", "2026-12-02T14:00:00Z"),
      saved("Third", "track-2", oldest),
      saved("Exact", "exact", oldest, { id: otherId, name: "Exact" }),
      saved("Exact in progress", "exact-progress", oldest, { id: thirdId, name: "Exact in progress" }),
      saved("Exact pending", "exact-pending", oldest, { id: "D".repeat(22), name: "Exact pending" }),
    ]);

    const report = await getLikedUnloggedReport(db);
    expect(report.summary).toEqual({ total: 1, queued: 1, potentialDuplicates: 1, dismissed: 0 });
    const [item] = report.items;
    expect(item.inCatalogAlbum).toMatchObject({ id: queue.id, slug: "queued", status: "listen_to", coverPath: "covered.webp" });
    expect(item.artistListenedAlbums.map(({ slug, isPotentialDuplicate }) => [slug, isPotentialDuplicate])).toEqual([
      ["exact", false], ["exact-in-progress", false], ["exact-pending", false], ["logged", true], ["other", false],
    ]);
    expect(item.potentialDuplicates).toMatchObject([
      { id: titleMatch.id, rating: 93, releaseYear: 1998 }, { id: mbidMatch.id, status: "pending_review" },
    ]);
    expect(item.dateSuggestions).toEqual([
      { date: "2026-12-04", isoTimestamp: "2026-12-04T01:10:00.000Z", trackCount: 2, trackTitles: ["First", "Second"] },
      { date: "2026-12-02", isoTimestamp: "2026-12-02T14:00:00.000Z", trackCount: 1, trackTitles: ["Middle day"] },
      { date: "2026-12-01", isoTimestamp: "2026-12-01T08:00:00.000Z", trackCount: 1, trackTitles: ["Third"] },
    ]);
  });

  it("persists concurrent dismissals and restores just the selected release", async () => {
    const { db } = database;
    await scan([saved("First", "one", newest), saved("Other", "two", oldest, { id: otherId, name: "Other" })]);
    await Promise.all([setLikedUnloggedDismissed(db, albumId, true), setLikedUnloggedDismissed(db, otherId, true)]);
    await setLikedUnloggedDismissed(db, albumId, true);
    const [ignored] = await db.select().from(appSettings).where(eq(appSettings.key, "ignored_liked_unlogged_ids"));
    expect(ignored.value).toHaveLength(2);
    let report = await getLikedUnloggedReport(db);
    expect(report.summary).toMatchObject({ total: 0, dismissed: 2 });
    session.signedIn = true;
    const response = await dismissRoute(request("/dismiss", { spotifyId: albumId, dismissed: false }));
    expect(response.status).toBe(200);
    report = await response.json();
    expect(report.items.map(({ spotifyId }) => spotifyId)).toEqual([albumId]);
    expect(report.dismissed.map(({ spotifyId }) => spotifyId)).toEqual([otherId]);
  });

  it("promotes queued albums without refetching existing tracks and records the chosen listen once", async () => {
    const { db } = database;
    const [queued] = await db.insert(albums).values({
      slug: "queued", title: "Moon Safari", spotifyId: albumId, firstListenedAt: new Date(middle),
      lastListenedAt: new Date(newest), listenCount: 2, rating: 84, totalTracks: 3,
    }).returning();
    await db.insert(tracks).values([
      { albumId: queued.id, trackNumber: 1, title: "Matches by ID", spotifyId: "track-0" },
      { albumId: queued.id, trackNumber: 2, title: "Matches by title" },
      { albumId: queued.id, trackNumber: 3, title: "Matches by title", spotifyId: "different-id" },
    ]);
    await scan([saved("First", "track-0", newest), saved("  MATCHES BY TITLE ", "track-1", oldest)]);
    await setLikedUnloggedDismissed(db, albumId, true);
    await db.insert(jobs).values({ type: "enrich_album", payload: { albumId: queued.id } });

    const input = { spotifyId: albumId, listenedAt: "2026-12-01" };
    const [first, second] = await Promise.allSettled([
      publishLikedUnloggedAlbum(db, spotify, input), publishLikedUnloggedAlbum(db, spotify, input),
    ]);
    expect([first.status, second.status].sort()).toEqual(["fulfilled", "rejected"]);
    const success = first.status === "fulfilled" ? first.value : second.status === "fulfilled" ? second.value : null;
    const rejection = first.status === "rejected" ? first.reason : second.status === "rejected" ? second.reason : null;
    const date = new Date("2026-12-01");
    expect(success).toMatchObject({
      id: queued.id, status: "pending_review", rating: 84, listenCount: 2, firstListenedAt: date, lastListenedAt: new Date(newest),
    });
    expect(rejection).toMatchObject({ status: 409 });
    expect(spotify.getAlbum).not.toHaveBeenCalled();
    expect(await db.select().from(listenEvents)).toMatchObject([
      { albumId: queued.id, listenedAt: date, source: "manual", totalTracks: 3 },
    ]);
    expect(await db.select().from(tracks).orderBy(tracks.trackNumber)).toMatchObject([
      { spotifyLiked: true }, { spotifyLiked: true }, { spotifyLiked: false },
    ]);
    expect(await db.select().from(jobs).orderBy(jobs.type)).toMatchObject([
      { type: "embed_audio", payload: { albumId: queued.id } }, { type: "enrich_album", payload: { albumId: queued.id } },
    ]);
    const [ignored] = await db.select().from(appSettings).where(eq(appSettings.key, "ignored_liked_unlogged_ids"));
    expect(ignored.value).toEqual([]);
  });

  it("fetches missing queued tracks and imports a new release through the authenticated API", async () => {
    const { db } = database;
    await db.insert(albums).values({ slug: "queued", title: "Queued", spotifyId: otherId });
    const getAlbum = vi.spyOn(SpotifyClient.prototype, "getAlbum").mockImplementation(async (id) => fullAlbum(id));
    const [first, second] = fullAlbum().tracks;
    const getSavedTracks = vi.spyOn(SpotifyClient.prototype, "getSavedTracks").mockResolvedValue(page([
      saved(first.name, first.id, newest), saved(second.name, second.id, oldest, { id: otherId, name: "Queued" }),
    ]));
    session.signedIn = true;
    const scanResponse = await syncRoute(request("/sync"));
    expect(await scanResponse.json()).toMatchObject({ skipped: false, summary: { total: 2, queued: 1 } });
    expect(getSavedTracks).toHaveBeenCalledExactlyOnceWith(50, 0);

    const queued = await publishRoute(request("/publish", { spotifyId: otherId, listenedAt: newest }));
    expect(await queued.json()).toMatchObject({ album: { slug: "queued", status: "pending_review" }, report: { summary: { total: 1 } } });
    const created = await publishRoute(request("/publish", { spotifyId: albumId, listenedAt: oldest, status: "reviewed", rating: 92 }));
    expect(created.status).toBe(200);
    const { album, report } = await created.json();
    expect(album).toMatchObject({
      title: sourceAlbum.name, spotifyId: albumId, status: "reviewed", rating: 92, listenCount: 1,
      firstListenedAt: new Date(oldest).toISOString(), lastListenedAt: new Date(oldest).toISOString(),
    });
    expect(report.summary.total).toBe(0);
    expect(getAlbum.mock.calls).toEqual([[otherId], [albumId]]);
    expect(await db.select().from(tracks).where(eq(tracks.albumId, album.id)).orderBy(tracks.trackNumber)).toMatchObject([
      { title: first.name, spotifyLiked: true }, { title: second.name, spotifyLiked: false }, { spotifyLiked: false },
    ]);
    expect(await db.select({ name: artists.name }).from(albumArtists).innerJoin(artists, eq(albumArtists.artistId, artists.id))
      .where(eq(albumArtists.albumId, album.id))).toEqual([{ name: "Air" }]);
    const actual = await reportRoute(request());
    expect(actual.headers.get("cache-control")).toBe("no-store");
    expect(await actual.json()).toEqual(report);
  });

  it("leaves catalog state and dismissals intact when Spotify fails", async () => {
    const { db } = database;
    await db.insert(albums).values({ slug: "queued", title: "Queued", spotifyId: albumId });
    await setLikedUnloggedDismissed(db, albumId, true);
    spotify.getAlbum.mockRejectedValue(new Error("Spotify unavailable"));
    await expect(publishLikedUnloggedAlbum(db, spotify, { spotifyId: albumId, listenedAt: oldest }))
      .rejects.toThrow("Spotify unavailable");
    expect(await db.select().from(albums).where(inArray(albums.spotifyId, [albumId]))).toMatchObject([{ status: "listen_to" }]);
    expect(await db.select().from(jobs)).toEqual([]);
    expect(await db.select().from(listenEvents)).toEqual([]);
    const [ignored] = await db.select().from(appSettings).where(eq(appSettings.key, "ignored_liked_unlogged_ids"));
    expect(ignored.value).toEqual([albumId]);
  });
});
