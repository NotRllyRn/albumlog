import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { eq, inArray } from "drizzle-orm";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { POST as enrichRoute } from "@/app/api/admin/albums/[id]/enrich/route";
import { GET as discoveryRoute } from "@/app/api/discovery/[albumId]/route";
import { getDatabase } from "@/db";
import { albumArtists, albumGenres, albums, artists, externalDiscoveryCache, genres, tracks } from "@/db/schema";
import { readImage, storeImage } from "@/lib/media";

import * as apple from "./apple-music";
import * as discogs from "./discogs";
import { getAlbumInfo } from "./lastfm";
import { fetchRemoteImage } from "./media-download";
import { getReleaseGroup, searchReleaseGroup } from "./musicbrainz";
import { enrichAlbum, fetchExternalDiscovery } from "./pipeline";

vi.mock("./media-download", () => ({ fetchRemoteImage: vi.fn() }));
vi.mock("@/lib/auth", async (original) => ({
  ...await original<typeof import("@/lib/auth")>(),
  requireAdminApi: async () => null,
}));

const mbid = "b3dfbd8d-9645-46f3-83c2-a9c8fe2e1686";
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0x00]);
const group = (artist: string, title: string) => ({
  id: mbid, title, "artist-credit": [{ name: artist }], "first-release-date": "1999-04-02",
  "primary-type": "Album", "secondary-types": ["Live"],
  genres: [{ name: "Post-Rock", count: 5 }], tags: [{ name: "2010s", count: 100 }],
});

function mockHttp(handler: (url: URL, headers: Headers) => unknown) {
  const fetch = vi.fn(async (input: string | URL, options?: RequestInit) => {
    const result = await handler(new URL(input), new Headers(options?.headers));
    return result instanceof Response ? result : Response.json(result);
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.mocked(fetchRemoteImage).mockReset();
});

describe("metadata providers", () => {
  it("filters Last.fm time, list and personal tags and weights genres", async () => {
    vi.stubEnv("LASTFM_API_KEY", "test-key");
    mockHttp((url) => {
      expect(url.searchParams.get("api_key")).toBe("test-key");
      return { album: {
        name: "An album", artist: "The Artist", mbid, playcount: "9876543210123", url: "https://www.last.fm/music/album",
        tags: { tag: [
          ...["2001", "aoty", "Best Of 1999", "Seen LIVE", "favorites", "under 500", "favorite", "21 savage"]
            .map((name) => ({ name, count: "1000" })),
          { name: "shoegaze", count: "10" }, { name: "noise pop", count: "3" },
        ] },
      } };
    });
    expect(await getAlbumInfo("The Artist", "An Album")).toMatchObject({
      mbid, lastfmPlaycount: 9876543210123n, lastfmUrl: "https://www.last.fm/music/album",
      tags: [{ name: "shoegaze", weight: 1 }, { name: "noise pop", weight: 0.3 }],
    });
  });

  it("makes no Last.fm or Discogs calls with missing credentials", async () => {
    vi.stubEnv("LASTFM_API_KEY", undefined);
    vi.stubEnv("DISCOGS_TOKEN", undefined);
    vi.stubEnv("DISCOGS_CONSUMER_KEY", "test-key-without-secret");
    vi.stubEnv("DISCOGS_CONSUMER_SECRET", undefined);
    const fetch = mockHttp(() => ({}));
    expect(await getAlbumInfo("Artist", "Album")).toBeNull();
    expect(await discogs.searchRelease("Artist", "Album")).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("matches MusicBrainz title and artist, preserves date precision and spaces requests", async () => {
    const started: number[] = [];
    mockHttp((url, headers) => {
      expect(headers.get("user-agent")).toBe("albumlog/0.1 (https://github.com/NotRllyRn/albumlog)");
      started.push(Date.now());
      if (url.pathname.endsWith(mbid)) {
        expect(url.searchParams.get("inc")).toBe("tags+genres");
        return { ...group("Elán", 'A "title"'), "first-release-date": "1999-04" };
      }
      expect(url.searchParams.get("query")).toContain('releasegroup:"A \\"title\\""');
      return { "release-groups": [
        { ...group("Other Artist", 'A "title"'), score: 100 },
        { ...group("Elán", 'A "title"'), score: 91 },
      ] };
    });
    const [matched, details] = await Promise.all([searchReleaseGroup("Elan", 'A "title"'), getReleaseGroup(mbid)]);
    expect(matched).toEqual({
      mbid, releaseDate: "1999-04-02", releaseYear: 1999, releaseType: "live",
      genres: [{ name: "Post-Rock", weight: 1 }],
    });
    expect(details).toMatchObject({ releaseDate: "1999-04", genres: [{ name: "Post-Rock", weight: 1 }] });
    expect(started[1] - started[0]).toBeGreaterThanOrEqual(1_100);
  });

  it("rejects unrelated or ambiguous MusicBrainz results", async () => {
    mockHttp(() => ({ "release-groups": [
      { ...group("Wrong artist", "Catalog album"), score: 100 },
      { ...group("Catalog artist", "Different title"), score: 100 },
      { ...group("Catalog artist", "Catalog album"), score: 99 },
      { ...group("Catalog artist", "Catalog album"), score: 99, id: randomUUID() },
    ] }));
    expect(await searchReleaseGroup("Catalog artist", "Catalog album")).toBeNull();
  });

  it("authenticates Discogs and chooses the earliest exact match before numbered artists", async () => {
    vi.stubEnv("DISCOGS_TOKEN", "discogs-key");
    vi.stubEnv("DISCOGS_CONSUMER_KEY", "consumer-key");
    vi.stubEnv("DISCOGS_CONSUMER_SECRET", "consumer-secret");
    mockHttp((url, headers) => {
      expect(url.hostname).toBe("api.discogs.com");
      expect(headers.get("authorization")).toBe("Discogs token=discogs-key");
      return { results: [
        { id: 1, title: "Other - Album", year: "1980" },
        { id: 2, title: "Artist - Album", year: "2024" },
        { id: 3, title: "Artist (2) - Album", year: "1990" },
        { id: 4, title: "Artist - Album", year: "1995", genre: ["Rock"], style: ["Indie Rock"], cover_image: "https://example.com/art" },
      ] };
    });
    expect(await discogs.searchRelease("Artist", "Album")).toEqual({
      discogsId: "4", releaseYear: 1995, coverUrl: "https://example.com/art",
      tags: [{ name: "Indie Rock", weight: 1 }, { name: "Rock", weight: 0.85 }],
    });
  });

  it("authenticates Discogs with a consumer key and secret when the token is absent", async () => {
    vi.stubEnv("DISCOGS_TOKEN", undefined);
    vi.stubEnv("DISCOGS_CONSUMER_KEY", "consumer-key");
    vi.stubEnv("DISCOGS_CONSUMER_SECRET", "consumer-secret");
    const fetch = mockHttp((_url, headers) => {
      expect(headers.get("authorization")).toBe("Discogs key=consumer-key, secret=consumer-secret");
      return { results: [] };
    });
    expect(await discogs.searchRelease("Artist", "Album")).toBeNull();
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([undefined, "apple-token"])("uses Apple Music or the public iTunes fallback (token %s)", async (token) => {
    vi.stubEnv("APPLE_MUSIC_TOKEN", token);
    const fetch = mockHttp((url, headers) => {
      if (url.hostname === "api.music.apple.com") {
        expect(headers.get("authorization")).toBe("Bearer apple-token");
        return { results: { albums: { data: [{ id: "33", attributes: {
          name: "Album", artistName: "Artist", releaseDate: "1991", genreNames: ["Jazz", "Music"],
          artwork: { url: "https://example.com/{w}x{h}bb.jpg" },
        } }] } } };
      }
      expect(headers.has("authorization")).toBe(false);
      return { results: [{ collectionName: "Album", artistName: "Artist", collectionId: 33,
        releaseDate: "1991-06-15T00:00:00Z", primaryGenreName: "Jazz", artworkUrl100: "https://example.com/100x100bb.jpg" }] };
    });
    expect(await apple.searchRelease("Artist", "Album")).toEqual({
      appleMusicId: "33", releaseDate: token ? "1991" : "1991-06-15",
      coverUrl: "https://example.com/1000x1000bb.jpg", tags: [{ name: "Jazz", weight: 1 }],
    });
    expect(new URL(fetch.mock.calls[0][0]).hostname).toBe(token ? "api.music.apple.com" : "itunes.apple.com");
  });
});

const testDatabaseUrl = process.env.ALBUMLOG_TEST_ENRICHMENT_DATABASE_URL;
describe.skipIf(!testDatabaseUrl)("album enrichment and discovery with PostgreSQL", () => {
  const albumIds: string[] = [];
  const artistIds: string[] = [];
  const genreNames: string[] = [];

  function connection() {
    vi.stubEnv("DATABASE_URL", testDatabaseUrl);
    return getDatabase();
  }

  async function seedAlbum(overrides: Partial<typeof albums.$inferInsert> = {}, artistName?: string) {
    const { db } = connection();
    const suffix = randomUUID();
    const [album] = await db.insert(albums).values({ slug: suffix, title: "Catalog Album " + suffix, ...overrides }).returning();
    albumIds.push(album.id);
    const [artist] = await db.insert(artists).values({ slug: suffix, name: artistName ?? "Catalog Artist " + suffix }).returning();
    artistIds.push(artist.id);
    await db.insert(albumArtists).values({ albumId: album.id, artistId: artist.id, position: 1 });
    return { db, album, artist };
  }

  afterAll(async () => {
    const { db, pool } = connection();
    try {
      if (albumIds.length) await db.delete(albums).where(inArray(albums.id, albumIds));
      if (artistIds.length) await db.delete(artists).where(inArray(artists.id, artistIds));
      if (genreNames.length) await db.delete(genres).where(inArray(genres.name, genreNames));
    } finally {
      await pool.end();
      vi.unstubAllEnvs();
    }
  });

  it("preserves field locks, review values, and highlights while saving unlocked metadata", async () => {
    const lockedFields = {
      releaseDate: true, releaseYear: true, releaseType: true, coverPath: true, genres: true, lastfmPlaycount: true,
    };
    const original = {
      releaseDate: "2020", releaseType: "ep" as const, releaseYear: 2020, coverUrl: "https://example.com/manual.jpg",
      rating: 93, favorite: true, notes: "Notes", reviewBody: "Review", hidden: true, unreleased: true, lockedFields,
    };
    const { db, album, artist } = await seedAlbum(original);
    await db.insert(tracks).values({ title: "Highlight", trackNumber: 1, highlight: true, albumId: album.id });
    vi.stubEnv("LASTFM_API_KEY", "lastfm-test");
    const fetch = mockHttp((url) => {
      if (url.hostname === "musicbrainz.org") {
        const match = group(artist.name, album.title);
        return url.pathname.endsWith(mbid) ? match : { "release-groups": [{ ...match, genres: undefined }] };
      }
      return { album: {
        artist: artist.name, name: album.title, playcount: "99", url: "https://www.last.fm/music/album",
        image: [{ "#text": "https://example.com/provider.jpg" }],
      } };
    });
    const result = await enrichAlbum(db, album.id);
    expect(result.providersUsed).toEqual(["lastfm", "musicbrainz"]);
    expect(result.appliedFields).toEqual(["lastfmUrl", "mbid", "originalReleaseYear"]);
    expect(result.skippedLockedFields).toEqual(expect.arrayContaining([
      "releaseDate", "releaseYear", "releaseType", "coverUrl", "genres", "lastfmPlaycount",
    ]));
    const [saved] = await db.select().from(albums).where(eq(albums.id, album.id));
    expect(saved).toMatchObject({ ...original, rating: 93, mbid, coverPath: null, lastfmPlaycount: null });
    expect(await db.select().from(tracks).where(eq(tracks.albumId, album.id))).toMatchObject([{ title: "Highlight", highlight: true }]);
    expect(await db.select().from(albumGenres).where(eq(albumGenres.albumId, album.id))).toEqual([]);
    expect(fetchRemoteImage).not.toHaveBeenCalled();
    expect(fetch.mock.calls.filter(([url]) => {
      const parsed = new URL(url);
      return parsed.hostname !== "api.deezer.com" && parsed.searchParams.get("method") !== "track.getInfo";
    })).toHaveLength(3);
  });

  it("fills missing fields from fallbacks, stores artwork, and refreshes providers explicitly", { timeout: 10_000 }, async () => {
    const { db, album, artist } = await seedAlbum();
    const media = await mkdtemp(join(tmpdir(), "albumlog-enrichment-test-"));
    const tag = "Test Rock " + randomUUID();
    genreNames.push(tag);
    vi.stubEnv("MEDIA_DIR", media);
    vi.stubEnv("LASTFM_API_KEY", undefined);
    vi.stubEnv("DISCOGS_TOKEN", "discogs-test");
    vi.stubEnv("APPLE_MUSIC_TOKEN", undefined);
    vi.mocked(fetchRemoteImage).mockResolvedValue(jpeg);
    const fetch = mockHttp((url) => {
      if (url.hostname === "api.discogs.com") {
        return { results: [{ id: 101, title: `${artist.name} - ${album.title}`, year: "1992", style: [tag] }] };
      }
      if (url.hostname === "itunes.apple.com") {
        return { results: [{ collectionId: 202, artistName: artist.name, collectionName: album.title,
          releaseDate: "1992-02-03T00:00:00Z", artworkUrl100: "https://example.com/100x100bb.jpg" }] };
      }
      return { "release-groups": [] };
    });

    try {
      const result = await enrichAlbum(db, album.id);
      expect(result.providersUsed).toEqual(["apple_music", "discogs"]);
      expect(result.appliedFields).toEqual(expect.arrayContaining([
        "releaseDate", "releaseYear", "coverUrl", "coverPath", "genres", "discogsId", "appleMusicId",
      ]));
      const [saved] = await db.select().from(albums).where(eq(albums.id, album.id));
      expect(saved).toMatchObject({
        discogsId: "101", appleMusicId: "202", releaseDate: "1992-02-03", releaseYear: 1992,
        coverUrl: "https://example.com/1000x1000bb.jpg",
      });
      expect(await readImage(saved.coverPath!)).toMatchObject({ bytes: jpeg });
      expect(await db.select().from(albumGenres).where(eq(albumGenres.albumId, album.id)))
        .toMatchObject([{ weight: 1, source: "discogs" }]);
      fetch.mockClear();
      expect((await enrichAlbum(db, album.id)).providersUsed).toEqual(["discogs"]);
      expect(fetch.mock.calls.map(([url]) => new URL(url).hostname).filter((host) => host !== "api.deezer.com"))
        .toEqual(["musicbrainz.org", "api.discogs.com"]);
      expect((await enrichAlbum(db, album.id, { includeFallbacks: true })).providersUsed).toEqual(["apple_music", "discogs"]);
    } finally {
      await rm(media, { recursive: true, force: true });
    }
  });

  it("keeps cached artwork until a Spotify replacement is stored", { timeout: 10_000 }, async () => {
    const media = await mkdtemp(join(tmpdir(), "albumlog-enrichment-test-"));
    vi.stubEnv("MEDIA_DIR", media);
    vi.stubEnv("SPOTIFY_ACCESS_TOKEN", "catalog-token");
    vi.stubGlobal("albumlogSpotify", undefined);
    const spotifyId = randomUUID().replaceAll("-", "").slice(0, 22);
    const oldUrl = "https://i.scdn.co/image/old";
    const newUrl = "https://i.scdn.co/image/new";
    try {
      const cached = (await storeImage(jpeg))!;
      const { db, album } = await seedAlbum({ spotifyId, coverPath: cached.path, coverUrl: oldUrl });
      mockHttp((url) => url.hostname === "api.spotify.com"
        ? { id: spotifyId, name: album.title, album_type: "album", images: [{ url: newUrl }], tracks: { items: [] } }
        : {});
      const download = vi.mocked(fetchRemoteImage).mockRejectedValueOnce(new Error("Offline"))
        .mockResolvedValueOnce(Buffer.from("invalid image")).mockResolvedValueOnce(jpeg);
      const saved = async () => (await db.select().from(albums).where(eq(albums.id, album.id)))[0];

      for (let attempt = 0; attempt < 2; attempt++) {
        await enrichAlbum(db, album.id);
        expect(await saved()).toMatchObject({ coverUrl: oldUrl, coverPath: cached.path });
        expect(await readImage(cached.path)).toMatchObject({ bytes: jpeg });
      }
      await enrichAlbum(db, album.id);
      const replaced = await saved();
      expect(replaced.coverUrl).toBe(newUrl);
      expect(replaced.coverPath).not.toBe(cached.path);
      expect(await readImage(replaced.coverPath!)).toMatchObject({ bytes: jpeg });
      expect(download.mock.calls).toEqual([[newUrl], [newUrl], [newUrl]]);
    } finally {
      await rm(media, { recursive: true, force: true });
    }
  });

  it.each([
    {
      label: "takes the strongest five MusicBrainz votes and skips Discogs",
      mb: ["blues", "post-rock", "shoegaze", "jazz", "techno", "ambient"],
      votes: [2, 10, 7, 2, 9, 8],
      styles: ["indie rock"],
      broad: [],
      discogsCalled: false,
      expected: { "ambient": "musicbrainz", "blues": "musicbrainz", "post-rock": "musicbrainz",
        "shoegaze": "musicbrainz", "techno": "musicbrainz" },
    },
    {
      label: "fills from Discogs, skipping a MusicBrainz overlap",
      mb: ["post-rock", "shoegaze"],
      votes: [5, 3],
      styles: ["post rock", "indie rock", "noise pop"],
      broad: ["blues"],
      discogsCalled: true,
      expected: { "post-rock": "musicbrainz", "shoegaze": "musicbrainz", "indie-rock": "discogs",
        "noise-pop": "discogs", "blues": "discogs" },
    },
    {
      label: "prefers Discogs styles over broad genres and breaks ties by listed order",
      mb: ["post-rock", "shoegaze"],
      votes: [5, 3],
      styles: ["post rock", "indie rock", "noise pop", "art rock", "ambient"],
      broad: ["blues"],
      discogsCalled: true,
      expected: { "post-rock": "musicbrainz", "shoegaze": "musicbrainz", "indie-rock": "discogs",
        "noise-pop": "discogs", "art-rock": "discogs" },
    },
    {
      label: "fills four remaining slots with the strongest allowlisted Last.fm tags",
      mb: ["post-rock"],
      votes: [5],
      styles: [],
      broad: [],
      discogsCalled: true,
      expected: { "post-rock": "musicbrainz", "ambient": "lastfm", "blues": "lastfm",
        "r-b": "lastfm", "techno": "lastfm" },
    },
  ])("$label", async ({ mb, votes, styles, broad, discogsCalled, expected }) => {
    const { db, album, artist } = await seedAlbum({ mbid, releaseDate: "1999", lockedFields: { coverPath: true } });
    vi.stubEnv("LASTFM_API_KEY", "lastfm-test");
    vi.stubEnv("DISCOGS_TOKEN", "discogs-test");
    const fetch = mockHttp((url) => {
      if (url.hostname === "musicbrainz.org") {
        return { ...group(artist.name, album.title), genres: mb.map((name, index) => ({ name, count: votes[index] })) };
      }
      if (url.hostname === "api.discogs.com") {
        return { results: [{ id: 101, title: `${artist.name} - ${album.title}`, style: styles, genre: broad }] };
      }
      return { album: { artist: artist.name, name: album.title, tags: { tag: [
        { name: "420", count: 200 }, { name: "post-rock", count: 12 }, { name: "jazz", count: 1 },
        { name: "techno", count: 8 }, { name: "rnb", count: 10 }, { name: "blues", count: 8 },
        { name: "ambient", count: 9 },
      ] } } };
    });

    const stale = "Stale provider genre " + randomUUID();
    genreNames.push(stale);
    const [oldGenre] = await db.insert(genres).values({ name: stale, slug: stale }).returning();
    await db.insert(albumGenres).values({ albumId: album.id, genreId: oldGenre.id, source: "lastfm" });

    await enrichAlbum(db, album.id);
    const links = await db.select({ source: albumGenres.source, slug: genres.slug })
      .from(albumGenres).innerJoin(genres, eq(genres.id, albumGenres.genreId))
      .where(eq(albumGenres.albumId, album.id));
    expect(links).toHaveLength(5);
    expect(Object.fromEntries(links.map(({ slug, source }) => [slug, source]))).toEqual(expected);
    expect(fetch.mock.calls.some(([url]) => new URL(url).hostname === "api.discogs.com")).toBe(discogsCalled);
  });

  it("hydrates Spotify tracks and IDs, preserves highlights, previews and locks, and refreshes metadata vectors", async () => {
    const spotifyId = "6jaL3NSaRM2b2shvafGB1w";
    const { db, album, artist } = await seedAlbum({ spotifyId, discogsId: "manual-discogs", appleMusicId: "manual-apple",
      lockedFields: { discogsId: true, releaseDate: true }, releaseDate: "1984" });
    const trackId = randomUUID();
    const previewUrl = `/api/previews/${trackId}.webm`;
    const [highlight] = await db.insert(tracks).values({
      id: trackId, title: "Album track", trackNumber: 1, highlight: true, albumId: album.id, previewUrl,
    }).returning();
    vi.stubEnv("SPOTIFY_ACCESS_TOKEN", "catalog-token");
    vi.stubEnv("DISCOGS_TOKEN", "discogs-test");
    vi.mocked(fetchRemoteImage).mockRejectedValue(new Error("Offline"));
    let trackTitle = "Album track";
    mockHttp((url, headers) => {
      if (url.hostname === "api.spotify.com") {
        expect(headers.get("authorization")).toBe("Bearer catalog-token");
        return {
          id: spotifyId, name: album.title, album_type: "album", release_date: "2021-03-26", total_tracks: 1,
          external_urls: { spotify: `https://open.spotify.com/album/${spotifyId}` },
          images: [{ url: "https://i.scdn.co/image/album" }],
          tracks: { offset: 0, next: null, items: [{ id: "relinked-id", linked_from: { id: "canonical-id" },
            name: trackTitle, duration_ms: 90_000, disc_number: 1, track_number: 1, explicit: true }] },
        };
      }
      if (url.hostname === "api.discogs.com") {
        return { results: [{ id: 101, title: `${artist.name} - ${album.title}` }] };
      }
      if (url.hostname === "itunes.apple.com") {
        return { results: [{ collectionId: 101, artistName: artist.name, collectionName: album.title }] };
      }
      return { "release-groups": [] };
    });

    const result = await enrichAlbum(db, album.id, { includeFallbacks: true });
    expect(result.providersUsed).toContain("spotify");
    expect(result.skippedLockedFields).toEqual(expect.arrayContaining(["discogsId", "releaseDate"]));
    const [saved] = await db.select().from(albums).where(eq(albums.id, album.id));
    expect(saved).toMatchObject({
      releaseDate: "1984", discogsId: "manual-discogs", appleMusicId: "101",
      coverUrl: "https://i.scdn.co/image/album", coverPath: null, lengthMs: 90_000, totalTracks: 1, explicit: true,
      spotifyUrl: `https://open.spotify.com/album/${spotifyId}`, metadataVec: expect.any(Array),
    });
    const storedTrack = () => db.select().from(tracks).where(eq(tracks.albumId, album.id));
    expect(await storedTrack()).toMatchObject([{
      id: highlight.id, highlight: true, spotifyId: "canonical-id", title: trackTitle, previewUrl,
    }]);

    await db.update(albums).set({ lockedFields: { tracks: true } }).where(eq(albums.id, album.id));
    trackTitle = "Provider renamed the track";
    const origin = "https://albumlog.test";
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", origin);
    const response = await enrichRoute(new Request(`${origin}/api/admin/albums/${album.id}/enrich`, {
      method: "POST", headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ includeFallbacks: false }),
    }), { params: Promise.resolve({ id: album.id }) });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      skippedLockedFields: expect.arrayContaining(["tracks"]),
      album: { tracks: [{ id: highlight.id, highlight: true, title: "Album track" }] },
    });
    expect(await storedTrack()).toMatchObject([{ id: highlight.id, highlight: true, title: "Album track" }]);
  }, 10_000);

  it.each(["discogsId", "appleMusicId"] as const)("refreshes populated provider IDs while %s is locked", async (locked) => {
    const { db, album, artist } = await seedAlbum({
      discogsId: "11", appleMusicId: "22", lockedFields: { [locked]: true, coverPath: true },
    });
    vi.stubEnv("DISCOGS_TOKEN", "discogs-test");
    mockHttp((url) => {
      if (url.hostname === "api.discogs.com") {
        return { results: [{ id: 101, title: `${artist.name} - ${album.title}` }] };
      }
      if (url.hostname === "itunes.apple.com") {
        return { results: [{ collectionId: 202, artistName: artist.name, collectionName: album.title }] };
      }
      return { "release-groups": [] };
    });

    const result = await enrichAlbum(db, album.id, { includeFallbacks: true });
    expect(result.skippedLockedFields).toContain(locked);
    expect(result.appliedFields).toContain(locked === "discogsId" ? "appleMusicId" : "discogsId");
    const [stored] = await db.select().from(albums).where(eq(albums.id, album.id));
    expect(stored).toMatchObject({
      discogsId: locked === "discogsId" ? "11" : "101",
      appleMusicId: locked === "appleMusicId" ? "22" : "202",
    });
  });

  it("discards MusicBrainz data when an admin changes the MBID during provider lookup", async () => {
    const { db, album, artist } = await seedAlbum({ mbid });
    const editedMbid = randomUUID();
    mockHttp(async (url) => {
      if (url.hostname === "musicbrainz.org") {
        expect(url.pathname).toContain(mbid);
        await db.update(albums).set({ mbid: editedMbid }).where(eq(albums.id, album.id));
        return group(artist.name, album.title);
      }
      return {};
    });
    const result = await enrichAlbum(db, album.id);
    expect(result.appliedFields).toEqual([]);
    expect(result.warnings.join(" ")).toContain("provider IDs changed");
    const [current] = await db.select().from(albums).where(eq(albums.id, album.id));
    expect(current).toMatchObject({ mbid: editedMbid, releaseDate: null });
    expect(await db.$count(albumGenres, eq(albumGenres.albumId, album.id))).toBe(0);
  });

  it("disambiguates a provider genre slug owned by unrelated manual taxonomy", async () => {
    const { db, album, artist } = await seedAlbum({ lockedFields: { coverPath: true } });
    const style = "Provider style " + randomUUID();
    const slug = style.toLowerCase().replaceAll(" ", "-");
    const manual = "Manual genre " + randomUUID();
    genreNames.push(style, manual);
    const [existing] = await db.insert(genres).values({ name: manual, slug }).returning();
    await db.insert(albumGenres).values({ albumId: album.id, genreId: existing.id, source: "manual" });
    vi.stubEnv("DISCOGS_TOKEN", "discogs-test");
    mockHttp((url) => url.hostname === "api.discogs.com"
      ? { results: [{ id: 101, title: `${artist.name} - ${album.title}`, style: [style] }] }
      : {});

    await enrichAlbum(db, album.id);
    await enrichAlbum(db, album.id);
    const links = await db.select({ name: genres.name, slug: genres.slug, source: albumGenres.source })
      .from(albumGenres).innerJoin(genres, eq(genres.id, albumGenres.genreId))
      .where(eq(albumGenres.albumId, album.id)).orderBy(genres.slug);
    expect(links).toEqual([
      { name: manual, slug, source: "manual" },
      { name: style, slug: slug + "-2", source: "discogs" },
    ]);
  });

  it("trims the weakest legacy auto genres on an empty refresh and respects locks", async () => {
    const { db, album } = await seedAlbum({ lockedFields: { genres: true } });
    const sources = ["discogs", "lastfm", "musicbrainz", "discogs_effnet", "discogs", "musicbrainz", "lastfm",
      "manual", "wordpress_import"];
    const rows = sources.map(() => ({ name: "Test genre " + randomUUID(), slug: randomUUID() }));
    genreNames.push(...rows.map(({ name }) => name));
    const inserted = await db.insert(genres).values(rows).returning({ id: genres.id });
    const links = inserted.map(({ id }, index) => ({ albumId: album.id, genreId: id, weight: 9 - index, source: sources[index] }));
    await db.insert(albumGenres).values(links);
    mockHttp(() => ({}));

    expect((await enrichAlbum(db, album.id)).appliedFields).not.toContain("genres");
    expect(await db.$count(albumGenres, eq(albumGenres.albumId, album.id))).toBe(9);
    await db.update(albums).set({ lockedFields: {} }).where(eq(albums.id, album.id));
    expect((await enrichAlbum(db, album.id)).appliedFields).toContain("genres");
    const remaining = await db.select().from(albumGenres).where(eq(albumGenres.albumId, album.id));
    expect(remaining).toHaveLength(7);
    expect(remaining).toEqual(expect.arrayContaining([...links.slice(0, 5), ...links.slice(7)]));
  });

  it("keeps audio tags when MusicBrainz matches protected links and uses free slots for Discogs", async () => {
    const { db, album, artist } = await seedAlbum({ mbid, releaseDate: "1999", lockedFields: { coverPath: true } });
    const sources = ["manual", "wordpress_import", "manual", "wordpress_import", "manual", "discogs_effnet"];
    const names = sources.map(() => "Test genre " + randomUUID());
    const discogsName = "Discogs genre " + randomUUID();
    genreNames.push(...names, discogsName);
    const rows = await db.insert(genres).values(names.map((name) => ({ name, slug: randomUUID() }))).returning();
    const links = rows.map(({ id }, index) => ({ albumId: album.id, genreId: id, weight: 1, source: sources[index] }));
    await db.insert(albumGenres).values(links);
    vi.stubEnv("DISCOGS_TOKEN", "discogs-test");
    mockHttp((url) => url.hostname === "api.discogs.com"
      ? { results: [{ id: 101, title: `${artist.name} - ${album.title}`, style: [discogsName] }] }
      : { ...group(artist.name, album.title), genres: names.slice(0, 5).map((name) => ({ name, count: 1 })) });

    await enrichAlbum(db, album.id);
    const remaining = await db.select().from(albumGenres).where(eq(albumGenres.albumId, album.id));
    expect(remaining).toHaveLength(7);
    expect(remaining).toEqual(expect.arrayContaining([...links, expect.objectContaining({ source: "discogs" })]));
  });

  it("caches successful empty discovery for seven days but retries provider failures", async () => {
    const { db, album } = await seedAlbum();
    vi.stubEnv("LASTFM_API_KEY", "lastfm-test");
    let fail = false;
    const fetch = mockHttp((url) => {
      expect(url.searchParams.get("method")).not.toBe("album.getSimilar");
      return fail ? new Response(null, { status: 503 }) : {};
    });
    expect(await fetchExternalDiscovery(db, album.id)).toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(2);
    fetch.mockClear();
    expect(await fetchExternalDiscovery(db, album.id)).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();

    await db.update(albums).set({ emptyDiscoveryFetchedAt: new Date(Date.now() - 8 * 86400_000) }).where(eq(albums.id, album.id));
    fail = true;
    expect(await fetchExternalDiscovery(db, album.id)).toEqual([]);
    expect(await fetchExternalDiscovery(db, album.id)).toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(4);
  }, 10_000);

  it("caches external results for seven days, excludes local albums, and refreshes stale rows", { timeout: 10_000 }, async () => {
    const { db, album } = await seedAlbum();
    const related = "Related artist " + randomUUID();
    const externalMbid = randomUUID();
    await seedAlbum({ title: "Already Local" }, related);
    vi.stubEnv("LASTFM_API_KEY", "lastfm-test");
    let lastfmTitle = "Discovery Pick";
    const fetch = mockHttp((url) => {
      if (url.hostname === "musicbrainz.org") {
        return { "release-groups": [{ ...group(related, "Another Discovery Pick"), id: externalMbid }] };
      }
      switch (url.searchParams.get("method")) {
        case "artist.getSimilar": return { similarartists: { artist: [{ name: related, match: "0.8" }] } };
        case "artist.getTopAlbums": return { topalbums: { album: [{ name: "Already Local" }, { name: lastfmTitle }] } };
        default: throw new Error("Unexpected HTTP call");
      }
    });
    const first = await fetchExternalDiscovery(db, album.id);
    expect(first).toMatchObject([
      { title: lastfmTitle, provider: "lastfm", similarityScore: expect.closeTo(0.8) },
      { title: "Another Discovery Pick", provider: "musicbrainz", metadata: { mbid: externalMbid } },
    ]);
    fetch.mockClear();
    const cached = await fetchExternalDiscovery(db, album.id);
    expect(cached.map(({ id }) => id).sort()).toEqual(first.map(({ id }) => id).sort());
    expect(fetch).not.toHaveBeenCalled();

    await db.update(externalDiscoveryCache).set({ fetchedAt: new Date(Date.now() - 8 * 86400_000) })
      .where(eq(externalDiscoveryCache.sourceAlbumId, album.id));
    lastfmTitle = "Fresh Discovery Pick";
    expect(await fetchExternalDiscovery(db, album.id)).toMatchObject([{ title: lastfmTitle }, { provider: "musicbrainz" }]);
    expect(fetch).toHaveBeenCalledTimes(3);

    const getDiscovery = () => discoveryRoute(new Request("http://localhost"), { params: Promise.resolve({ albumId: album.id }) });
    await db.update(albums).set({ status: "in_progress" }).where(eq(albums.id, album.id));
    expect((await getDiscovery()).status).toBe(404);
    await db.update(albums).set({ hidden: true, status: "listen_to" }).where(eq(albums.id, album.id));
    expect((await getDiscovery()).status).toBe(404);
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});

it("rejects invalid public discovery UUIDs before connecting to the database", async () => {
  const response = await discoveryRoute(new Request("http://localhost"), { params: Promise.resolve({ albumId: "invalid" }) });
  expect(response.status).toBe(400);
});
