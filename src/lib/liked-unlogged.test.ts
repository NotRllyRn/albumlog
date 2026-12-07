import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GET as reportRoute } from "@/app/api/admin/liked-unlogged/route";
import { POST as dismissRoute } from "@/app/api/admin/liked-unlogged/dismiss/route";
import { POST as publishRoute } from "@/app/api/admin/liked-unlogged/publish/route";
import { POST as syncRoute } from "@/app/api/admin/liked-unlogged/sync/route";
import { getDatabase } from "@/db";
import { albumArtists, albums, appSettings, artists, jobs, listenEvents, tracks } from "@/db/schema";
import { normalizeBaseAlbumTitle } from "@/lib/album-identity";
import { likedAlbumsCacheKey, likedTracksSyncKey, syncLikedTracks } from "@/lib/liked-tracks";
import { SpotifyClient, SpotifyError, type SpotifyAlbum, type SpotifySavedTracksPage } from "@/lib/spotify";
import { ignoredLibrarySpotifyIdsKey, mergedSpotifyAlbumAliasesKey } from "@/lib/spotify-catalog";
import { syncSavedLibrary } from "@/lib/tracker";

import {
  getLikedUnloggedReport, likedUnloggedPublishInput,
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
    expect(likedUnloggedPublishInput.parse({ spotifyId: albumId, expectedCatalogId: null, listenedAt: "2024-02-29", rating: 0 }))
      .toMatchObject({ status: "pending_review", rating: 0 });
    expect(likedUnloggedPublishInput.parse({ spotifyId: albumId, expectedCatalogId: null, listenedAt: middle, status: "reviewed", rating: 100 }))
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
      { status: "listen_to" }, { rating: 101 }, { rating: 81.5 }, { expectedCatalogId: undefined }, { expectedCatalogId: "bad" },
    ]) {
      expect((await publishRoute(request("/publish", { spotifyId: albumId, expectedCatalogId: null, listenedAt: newest, ...invalid }))).status).toBe(400);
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
      saved("Track one", "one", newest), saved("Track two", "two", newest), previous, noId, noId, single,
    ])).resolves.toMatchObject({ full: false, total: 6 });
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
      { albumId: titleMatch.id, artistId: airByName.id, position: 1, role: "featured" },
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

  it("hides already logged punctuation variants and only flags different editions for the primary artist", async () => {
    const { db } = database;
    const [rocky, air, guest] = await db.insert(artists).values([
      { slug: "rocky", name: "ASAP Rocky" }, { slug: "air", name: "Air" }, { slug: "guest", name: "Guest" },
    ]).returning();
    const [dumb, songs, settle, other] = await db.insert(albums).values([
      { title: "Don’t Be Dumb\u200e", slug: "dumb", spotifyId: "D".repeat(22), status: "reviewed" },
      { title: "Songs That Aren’t Mine", slug: "songs", spotifyId: "E".repeat(22), status: "pending_review" },
      { title: "Settle", slug: "settle", spotifyId: "F".repeat(22), status: "in_progress" },
      { title: "Settle (Special Edition)", slug: "unrelated", spotifyId: "G".repeat(22), status: "reviewed" },
    ]).returning();
    await db.insert(albumArtists).values([
      { albumId: dumb.id, artistId: guest.id, position: 0, role: "featured" },
      { albumId: dumb.id, artistId: rocky.id, position: 1 },
      { albumId: songs.id, artistId: guest.id, position: 0 },
      { albumId: songs.id, artistId: air.id, position: 1 },
      { albumId: settle.id, artistId: air.id, position: 0 },
      { albumId: other.id, artistId: guest.id, position: 0 },
      { albumId: other.id, artistId: air.id, position: 1, role: "featured" },
    ]);
    await scan([
      saved("First", "first", newest, { id: albumId, name: "Don't Be Dumb", artists: [{ id: "rocky", name: "A$AP Rocky" }] }),
      saved("Second", "second", oldest, { id: otherId, name: "Songs That Aren't Mine",
        artists: [...sourceAlbum.artists, { id: "spotify-guest", name: "Guest" }] }),
      saved("Third", "third", oldest, { id: thirdId, name: "Settle (Special Edition)" }),
    ]);

    const report = await getLikedUnloggedReport(db);
    expect(report.items.map(({ spotifyId, potentialDuplicates }) => [spotifyId, potentialDuplicates.map(({ id }) => id)]))
      .toEqual([[thirdId, [settle.id]]]);
    expect(report.items[0].artistListenedAlbums).toContainEqual(expect.objectContaining({ id: other.id, isPotentialDuplicate: false }));
    await expect(publishLikedUnloggedAlbum(db, spotify, { spotifyId: albumId, expectedCatalogId: null, listenedAt: oldest })).rejects
      .toMatchObject({ status: 409, message: "This album is already logged." });
    expect(spotify.getAlbum).not.toHaveBeenCalled();
  });

  it("promotes a queued exact match with another Spotify ID and keeps its tracklist and likes", async () => {
    const { db } = database;
    const [air] = await db.insert(artists).values({ slug: "air", name: "Air" }).returning();
    const [queued] = await db.insert(albums).values({ slug: "queued", title: "Songs That Aren’t Mine", spotifyId: otherId }).returning();
    await db.insert(albumArtists).values({ albumId: queued.id, artistId: air.id, position: 1 });
    await db.insert(tracks).values({ albumId: queued.id, trackNumber: 1, title: "It’s — “Mine”", spotifyId: "queued-track" });
    await scan([
      saved(`It's - "Mine"`, "alternate-track", newest, { id: albumId, name: "Songs That Aren't Mine", album_type: "single" }),
      saved(`It's - "Mine"`, "second-track", newest, { id: thirdId, name: "Songs That Aren't Mine" }),
    ]);
    await db.update(tracks).set({ spotifyLiked: false }).where(eq(tracks.albumId, queued.id));

    const report = await getLikedUnloggedReport(db);
    expect(report.summary).toMatchObject({ total: 2, queued: 2 });
    expect(report.items.map(({ inCatalogAlbum }) => inCatalogAlbum?.id)).toEqual([queued.id, queued.id]);
    const results = await Promise.allSettled([albumId, thirdId].map((spotifyId) =>
      publishLikedUnloggedAlbum(db, spotify, { spotifyId, expectedCatalogId: queued.id, listenedAt: oldest })));
    expect(results).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: "fulfilled", value: expect.objectContaining({ id: queued.id, spotifyId: otherId }) }),
      expect.objectContaining({ status: "rejected", reason: expect.objectContaining({ status: 409 }) }),
    ]));
    expect(spotify.getAlbum).not.toHaveBeenCalled();
    expect(await db.$count(albums)).toBe(1);
    expect(await db.$count(listenEvents)).toBe(1);
    expect(await db.select().from(tracks)).toMatchObject([{ title: "It’s — “Mine”", spotifyId: "queued-track", spotifyLiked: true }]);
    expect((await getLikedUnloggedReport(db)).items).toEqual([]);
  });

  it("reports multiple queued matches and refuses to publish into an arbitrary row", async () => {
    const { db } = database;
    const [air] = await db.insert(artists).values({ slug: "air", name: "Air" }).returning();
    const entries = await db.insert(albums).values([
      { slug: "first", title: "Songs That Aren’t Mine", spotifyId: otherId },
      { slug: "second", title: "Songs That Aren't Mine", spotifyId: thirdId },
    ]).returning();
    await db.insert(albumArtists).values(entries.map(({ id }) => ({ albumId: id, artistId: air.id, position: 0 })));
    await scan([saved("First", "first", oldest, { id: albumId, name: "Songs That Aren't Mine" })]);

    const report = await getLikedUnloggedReport(db);
    expect(report.items).toMatchObject([{ spotifyId: albumId, inCatalogAlbum: null, catalogConflict: true,
      conflictingQueuedAlbums: expect.arrayContaining(entries.map(({ id, slug }) => ({ id, slug }))) }]);
    await expect(publishLikedUnloggedAlbum(db, spotify, { spotifyId: albumId, expectedCatalogId: null, listenedAt: oldest })).rejects
      .toMatchObject({ status: 409, message: expect.stringContaining("linked catalog entries") });
    expect(spotify.getAlbum).not.toHaveBeenCalled();
    expect(await db.$count(albums)).toBe(2);
    expect(await db.$count(listenEvents)).toBe(0);
  });

  it("publishes a solo release separately from same-title queued collaborations", async () => {
    const { db } = database;
    const [lead, bob, carol] = await db.insert(artists).values([
      { slug: "air", name: "Air", spotifyId: "spotify-air" }, { slug: "bob", name: "Bob", spotifyId: "spotify-bob" },
      { slug: "carol", name: "Carol", spotifyId: "spotify-carol" },
    ]).returning();
    const [first, second] = await db.insert(albums).values([
      { slug: "air-and-bob", title: sourceAlbum.name, spotifyId: otherId },
      { slug: "air-and-carol", title: sourceAlbum.name, spotifyId: thirdId },
    ]).returning();
    await db.insert(albumArtists).values([
      { albumId: first.id, artistId: lead.id, position: 0 }, { albumId: first.id, artistId: bob.id, position: 1 },
      { albumId: second.id, artistId: lead.id, position: 0 }, { albumId: second.id, artistId: carol.id, position: 1 },
    ]);
    await scan([saved("Track", "track", oldest)]);
    expect((await getLikedUnloggedReport(db)).items).toMatchObject([{
      spotifyId: albumId, inCatalogAlbum: null, catalogConflict: false, conflictingQueuedAlbums: [],
    }]);

    spotify.getAlbum.mockResolvedValueOnce(fullAlbum());
    const published = await publishLikedUnloggedAlbum(db, spotify, { spotifyId: albumId, expectedCatalogId: null, listenedAt: oldest });
    expect(published).toMatchObject({ spotifyId: albumId, status: "pending_review" });
    expect(await db.select().from(albums).where(inArray(albums.id, [first.id, second.id])))
      .toMatchObject([{ status: "listen_to" }, { status: "listen_to" }]);
  });

  it("excludes an incompatible credited artist from MusicBrainz suggestions", async () => {
    const { db } = database;
    const mbid = "184ed71b-8a36-4c72-82ce-339ab6b96bd2";
    const [air, homonym] = await db.insert(artists).values([
      { slug: "air", name: "Air", spotifyId: "spotify-air" }, { slug: "homonym", name: "Air", spotifyId: "spotify-homonym" },
    ]).returning();
    const [queued, wrong, uncredited] = await db.insert(albums).values([
      { slug: "queued", title: sourceAlbum.name, spotifyId: albumId, mbid },
      { slug: "homonym", title: "A Different Record", status: "reviewed", mbid },
      { slug: "uncredited", title: "Moon Safari", status: "reviewed", mbid },
    ]).returning();
    await db.insert(albumArtists).values([
      { albumId: queued.id, artistId: air.id, position: 0 }, { albumId: wrong.id, artistId: homonym.id, position: 0 },
    ]);
    await scan([saved("Track", "track", oldest)]);
    const [item] = (await getLikedUnloggedReport(db)).items;
    expect(item.potentialDuplicates.map(({ id }) => id)).toEqual([uncredited.id]);
    expect(item.artistListenedAlbums).toEqual([]);
  });

  it.each(["import", "empty queue", "existing tracks", "locked tracks"])("restores a previously merged Spotify ID with %s", async (scenario) => {
    const { db } = database;
    const [air] = await db.insert(artists).values({ slug: "air", name: "Air", spotifyId: "spotify-air" }).returning();
    const [keeper] = await db.insert(albums).values({ slug: "original", title: "Moon Safari", status: "reviewed" }).returning();
    await db.insert(albumArtists).values({ albumId: keeper.id, artistId: air.id, position: 0 });
    const [queued] = scenario !== "import" ? await db.insert(albums).values({
      slug: "queued", title: sourceAlbum.name, spotifyId: otherId, spotifyUrl: `https://open.spotify.com/album/${otherId}`,
      ...(scenario === "locked tracks" ? { lockedFields: { tracks: true } } : {}),
    }).returning() : [];
    const keepId = scenario === "existing tracks" || scenario === "locked tracks";
    if (queued) {
      await db.insert(albumArtists).values({ albumId: queued.id, artistId: air.id, position: 0 });
      if (scenario === "existing tracks") {
        await db.insert(tracks).values({ albumId: queued.id, title: "Track", trackNumber: 1, spotifyId: "old-track" });
      }
    }
    await db.insert(appSettings).values([
      { key: mergedSpotifyAlbumAliasesKey, value: { [albumId]: keeper.id, [thirdId]: keeper.id } },
      { key: ignoredLibrarySpotifyIdsKey, value: [albumId, thirdId] },
    ]);
    await scan([saved("Track", "track", oldest)]);
    if (!keepId) spotify.getAlbum.mockResolvedValueOnce(fullAlbum());

    const published = await publishLikedUnloggedAlbum(db, spotify, { spotifyId: albumId, expectedCatalogId: queued?.id ?? null, listenedAt: oldest });
    const canonicalId = keepId ? otherId : albumId;
    expect(published).toMatchObject({ spotifyId: canonicalId, status: "pending_review" });
    expect(published.id).not.toBe(keeper.id);
    if (queued) expect(published.id).toBe(queued.id);
    const [aliases] = await db.select().from(appSettings).where(eq(appSettings.key, mergedSpotifyAlbumAliasesKey));
    expect(aliases.value).toEqual({
      [thirdId]: keeper.id, ...(queued ? { [keepId ? albumId : otherId]: expect.objectContaining({ albumId: queued.id }) } : {}),
    });
    const displaced = scenario === "empty queue";
    expect(await db.select().from(appSettings).where(eq(appSettings.key, ignoredLibrarySpotifyIdsKey)))
      .toMatchObject([{ value: displaced ? [thirdId, otherId] : [thirdId] }]);
    expect(await db.select().from(albums).where(eq(albums.id, published.id)))
      .toMatchObject([{ spotifyUrl: `https://open.spotify.com/album/${canonicalId}` }]);
    expect(spotify.getAlbum.mock.calls).toEqual(keepId ? [] : [[albumId]]);
    const storedTracks = await db.select().from(tracks).where(eq(tracks.albumId, published.id)).orderBy(tracks.trackNumber);
    expect(storedTracks.map(({ spotifyId }) => spotifyId)).toEqual(scenario === "existing tracks" ? ["old-track"]
      : scenario === "locked tracks" ? [] : fullAlbum().tracks.map(({ id }) => id));
    if (displaced) {
      const getSavedAlbums = vi.fn().mockResolvedValue({
        items: [{ album: { ...fullAlbum(otherId), name: "Retitled Spotify entry" }, added_at: oldest }], offset: 0, next: null,
      });
      expect(await syncSavedLibrary(db, { getSavedAlbums })).toEqual({ imported: 0 });
    }
  });

  it.each([
    { totalTracks: 5, releaseYear: 1998, status: "reviewed" },
    { totalTracks: 3, releaseYear: 2001, status: "listen_to" },
  ] as const)("keeps an exact-title release with conflicting edition metadata in review (%j)", async (metadata) => {
    const { db } = database;
    const [air] = await db.insert(artists).values({ slug: "air", name: "Air" }).returning();
    const [entry] = await db.insert(albums).values({ slug: "same-title", title: sourceAlbum.name, ...metadata }).returning();
    await db.insert(albumArtists).values({ albumId: entry.id, artistId: air.id, position: 0 });
    await scan([saved("Track", "track", oldest)]);
    expect((await getLikedUnloggedReport(db)).items).toMatchObject([{
      spotifyId: albumId, inCatalogAlbum: null,
      potentialDuplicates: [{ id: entry.id, editionConflict: true, ...metadata }],
    }]);
    expect(await db.select().from(albums)).toMatchObject([{ id: entry.id, spotifyId: null }]);

    spotify.getAlbum.mockResolvedValueOnce(fullAlbum());
    const published = await publishLikedUnloggedAlbum(db, spotify, { spotifyId: albumId, expectedCatalogId: null, listenedAt: newest });
    expect(published.id).not.toBe(entry.id);
    expect(await db.$count(albums)).toBe(2);
  });

  it("returns a refresh prompt when the queued row changes after the dialog opened", async () => {
    const { db } = database;
    const [air, collaborator] = await db.insert(artists).values([
      { slug: "air", name: "Air", spotifyId: "spotify-air" }, { slug: "guest", name: "Collaborator", spotifyId: "spotify-guest" },
    ]).returning();
    const [first] = await db.insert(albums).values({ slug: "first", title: sourceAlbum.name, spotifyId: otherId }).returning();
    await db.insert(albumArtists).values([
      { albumId: first.id, artistId: collaborator.id, position: 0 }, { albumId: first.id, artistId: air.id, position: 1 },
    ]);
    await scan([saved("Track", "track", oldest, { id: albumId, name: sourceAlbum.name,
      artists: [...sourceAlbum.artists, { id: "spotify-guest", name: "Collaborator" }] })]);
    const [item] = (await getLikedUnloggedReport(db)).items;
    expect(item.inCatalogAlbum?.id).toBe(first.id);
    await db.delete(albums).where(eq(albums.id, first.id));
    const [replacement] = await db.insert(albums).values({ slug: "replacement", title: sourceAlbum.name, spotifyId: thirdId }).returning();
    await db.insert(albumArtists).values([
      { albumId: replacement.id, artistId: air.id, position: 0 }, { albumId: replacement.id, artistId: collaborator.id, position: 1 },
    ]);

    session.signedIn = true;
    for (const expectedCatalogId of [first.id, null]) {
      const response = await publishRoute(request("/publish", { spotifyId: albumId, expectedCatalogId, listenedAt: oldest }));
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: "The catalog entry changed. Refresh Liked unlogged and reopen Publish." });
    }
    expect(await db.select().from(albums)).toMatchObject([{ id: replacement.id, status: "listen_to" }]);
    expect(await db.$count(listenEvents)).toBe(0);
  });

  it("rechecks for an exact queued match created during the Spotify lookup", async () => {
    const { db } = database;
    const [air] = await db.insert(artists).values({ slug: "air", name: "Air" }).returning();
    await scan([saved("Track", "track", oldest)]);
    expect((await getLikedUnloggedReport(db)).items[0].inCatalogAlbum).toBeNull();
    spotify.getAlbum.mockImplementationOnce(async () => {
      const [newRow] = await db.insert(albums).values({ slug: "new-queue", title: sourceAlbum.name, spotifyId: otherId }).returning();
      await db.insert(albumArtists).values({ albumId: newRow.id, artistId: air.id, position: 0 });
      return fullAlbum();
    });

    await expect(publishLikedUnloggedAlbum(db, spotify, { spotifyId: albumId, expectedCatalogId: null, listenedAt: oldest }))
      .rejects.toMatchObject({ status: 409, message: expect.stringContaining("Refresh Liked unlogged") });
    expect(await db.select().from(albums)).toMatchObject([{ spotifyId: otherId, status: "listen_to" }]);
    expect(await db.$count(listenEvents)).toBe(0);
  });

  it.each([true, false])("tries the liked ID after a queued Spotify 404 when compatible is %s", async (compatible) => {
    const { db } = database;
    const [air] = await db.insert(artists).values({ slug: "air", name: "Air" }).returning();
    const [queued] = await db.insert(albums).values({ slug: "queued", title: sourceAlbum.name, spotifyId: otherId,
      spotifyUrl: `https://open.spotify.com/album/${otherId}`, totalTracks: 3 }).returning();
    await db.insert(albumArtists).values({ albumId: queued.id, artistId: air.id, position: 0 });
    await scan([saved("Track", "track", oldest)]);
    spotify.getAlbum.mockRejectedValueOnce(new SpotifyError("Album unavailable", 404))
      .mockResolvedValueOnce({ ...fullAlbum(), total_tracks: compatible ? 3 : 5 });

    const publish = publishLikedUnloggedAlbum(db, spotify, { spotifyId: albumId, expectedCatalogId: queued.id, listenedAt: oldest });
    if (compatible) {
      await expect(publish).resolves.toMatchObject({ id: queued.id, spotifyId: albumId, status: "pending_review" });
      expect(await db.select().from(albums)).toMatchObject([{ id: queued.id, spotifyId: albumId, spotifyUrl: sourceAlbum.external_urls.spotify }]);
      const storedTracks = await db.select().from(tracks).where(eq(tracks.albumId, queued.id)).orderBy(tracks.trackNumber);
      expect(storedTracks.map(({ spotifyId }) => spotifyId)).toEqual(fullAlbum().tracks.map(({ id }) => id));
      expect(await db.select().from(appSettings).where(eq(appSettings.key, ignoredLibrarySpotifyIdsKey)))
        .toMatchObject([{ value: [otherId] }]);
      expect(await db.select().from(appSettings).where(eq(appSettings.key, mergedSpotifyAlbumAliasesKey)))
        .toMatchObject([{ value: { [otherId]: { albumId: queued.id } } }]);
    } else {
      await expect(publish).rejects.toMatchObject({ status: 409, message: expect.stringContaining("different edition") });
      expect(await db.select().from(albums)).toMatchObject([{ id: queued.id, spotifyId: otherId, status: "listen_to" }]);
      expect(await db.$count(tracks)).toBe(0);
      expect(await db.$count(listenEvents)).toBe(0);
      expect(await db.select().from(appSettings).where(inArray(appSettings.key, [ignoredLibrarySpotifyIdsKey, mergedSpotifyAlbumAliasesKey])))
        .toEqual([]);
    }
    expect(spotify.getAlbum.mock.calls).toEqual([[otherId], [albumId]]);
  });

  it.each([
    { field: "title", change: { name: "A Different Record" } },
    { field: "artist", change: { artists: [{ name: "Air", id: "spotify-homonym" }] } },
    { field: "track count", change: { total_tracks: 6 } },
    { field: "none", change: {} },
  ])("verifies the queued Spotify response when the differing field is $field", async ({ field, change }) => {
    const { db } = database;
    const [air] = await db.insert(artists).values({ slug: "air", name: "Air", spotifyId: "spotify-air" }).returning();
    const [queued] = await db.insert(albums).values({
      slug: "queued", title: sourceAlbum.name, spotifyId: otherId,
    }).returning();
    await db.insert(albumArtists).values({ albumId: queued.id, artistId: air.id, position: 0 });
    await scan([saved("Track", "track", oldest)]);
    spotify.getAlbum.mockResolvedValueOnce({ ...fullAlbum(otherId), ...change });

    const publish = publishLikedUnloggedAlbum(db, spotify, { spotifyId: albumId, expectedCatalogId: queued.id, listenedAt: oldest });
    if (field === "none") {
      await expect(publish).resolves.toMatchObject({ id: queued.id, spotifyId: otherId, status: "pending_review" });
      expect(await db.$count(tracks, eq(tracks.albumId, queued.id))).toBe(sourceAlbum.total_tracks);
    } else {
      await expect(publish).rejects.toMatchObject({ status: 409, message: expect.stringContaining("different edition") });
      expect(await db.select().from(albums)).toMatchObject([{ id: queued.id, spotifyId: otherId, status: "listen_to" }]);
      expect(await db.$count(tracks)).toBe(0);
      expect(await db.$count(listenEvents)).toBe(0);
      expect(await db.$count(jobs)).toBe(0);
    }
    expect(spotify.getAlbum).toHaveBeenCalledExactlyOnceWith(otherId);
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

    const input = { spotifyId: albumId, expectedCatalogId: queued.id, listenedAt: "2026-12-01" };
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
    const [queuedAlbum] = await db.insert(albums).values({ slug: "queued", title: "Queued", spotifyId: otherId }).returning();
    const getAlbum = vi.spyOn(SpotifyClient.prototype, "getAlbum").mockImplementation(async (id) => fullAlbum(id));
    const [first, second] = fullAlbum().tracks;
    const getSavedTracks = vi.spyOn(SpotifyClient.prototype, "getSavedTracks").mockResolvedValue(page([
      saved(first.name, first.id, newest), saved(second.name, second.id, oldest, { id: otherId, name: "Queued" }),
    ]));
    session.signedIn = true;
    const scanResponse = await syncRoute(request("/sync"));
    expect(await scanResponse.json()).toMatchObject({ skipped: false, summary: { total: 2, queued: 1 } });
    expect(getSavedTracks).toHaveBeenCalledExactlyOnceWith(50, 0);

    const queued = await publishRoute(request("/publish", { spotifyId: otherId, expectedCatalogId: queuedAlbum.id, listenedAt: newest }));
    expect(await queued.json()).toMatchObject({ album: { slug: "queued", status: "pending_review" }, report: { summary: { total: 1 } } });
    const created = await publishRoute(request("/publish", { spotifyId: albumId, expectedCatalogId: null, listenedAt: oldest, status: "reviewed", rating: 92 }));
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
    const [queued] = await db.insert(albums).values({ slug: "queued", title: "Queued", spotifyId: albumId }).returning();
    await setLikedUnloggedDismissed(db, albumId, true);
    spotify.getAlbum.mockRejectedValue(new Error("Spotify unavailable"));
    await expect(publishLikedUnloggedAlbum(db, spotify, { spotifyId: albumId, expectedCatalogId: queued.id, listenedAt: oldest }))
      .rejects.toThrow("Spotify unavailable");
    expect(await db.select().from(albums).where(inArray(albums.spotifyId, [albumId]))).toMatchObject([{ status: "listen_to" }]);
    expect(await db.select().from(jobs)).toEqual([]);
    expect(await db.select().from(listenEvents)).toEqual([]);
    const [ignored] = await db.select().from(appSettings).where(eq(appSettings.key, "ignored_liked_unlogged_ids"));
    expect(ignored.value).toEqual([albumId]);
  });
});
