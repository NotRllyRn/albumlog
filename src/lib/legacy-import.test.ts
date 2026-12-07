import { randomInt, randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { and, eq, inArray, or, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";

import * as schema from "@/db/schema";
import { fetchRemoteImage } from "@/lib/enrichment/media-download";

import {
  cacheWordPressImage, fetchWordPressCatalog, mapWordPressPost, readTrackerCatalog, runLegacyImport,
} from "./legacy-import";

vi.mock("@/lib/enrichment/media-download", () => ({ fetchRemoteImage: vi.fn() }));

const { albumArtists, albumGenres, albumSimilarityEdges, albums, appSettings, artists, genres, jobs, listenEvents, tracks } = schema;
const wordpressUrl = "https://legacy.example/site";
const temporaryPaths: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  await Promise.all(temporaryPaths.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function makeTrackerFile(rows: { id: string; title: string; posted?: boolean }[]) {
  const directory = await mkdtemp(join(tmpdir(), "albumlog-legacy-"));
  temporaryPaths.push(directory);
  const path = join(directory, "tracker.sqlite");
  const sqlite = new DatabaseSync(path);
  try {
    sqlite.exec(`
      create table saved_library_album (
        spotify_id text primary key, title text, artists_json text, release_type text,
        spotify_url text, cover_url text, is_posted_listened boolean
      );
      create table album_metadata_cache (spotify_id text primary key, lastfm_listeners integer, lastfm_playcount integer);
    `);
    const insert = sqlite.prepare("insert into saved_library_album values (?, ?, ?, 'ep', ?, ?, ?)");
    const cache = sqlite.prepare("insert into album_metadata_cache values (?, 201, ?)");
    for (const row of rows) {
      insert.run(row.id, row.title, JSON.stringify(["Artist & Friend"]), `https://open.spotify.com/album/${row.id}`,
        "https://legacy.example/queued.jpg", Number(row.posted ?? false));
      cache.run(row.id, row.posted ? null : 9_007_199_254_740_993n);
    }
  } finally {
    sqlite.close();
  }
  return { directory, path };
}

function addTrackerHistory(path: string, spotifyId: string) {
  const sqlite = new DatabaseSync(path);
  try {
    sqlite.exec(`
      create table audit_event (id integer primary key, event_type text, data_json text, timestamp text);
      create table release_lifecycle (spotify_id text, title text, completed_at text, published_at text, wordpress_post_id integer);
    `);
    const audit = sqlite.prepare("insert into audit_event(event_type, data_json, timestamp) values (?, ?, ?)");
    const data = JSON.stringify({ spotify_id: spotifyId });
    audit.run("release_published", data, "2022-09-01T16:30:00");
    audit.run("release_published", data, "2022-09-01T16:30:00Z");
    audit.run("release_published", data, "2024-02-01T07:00:00+01:00");
    audit.run("release_created", data, "2024-02-03T07:00:00");
    const lifecycle = sqlite.prepare("insert into release_lifecycle values (?, ?, ?, ?, ?)");
    lifecycle.run(spotifyId, "Archive album", "2025-02-01T07:00:00", null, null);
  } finally {
    sqlite.close();
  }
}

function wordpressFixture(termId = 100, suffix = "") {
  const post = {
    id: termId + 1,
    title: { rendered: "Caf&eacute; &#x266B; &amp; R&#038;B" },
    slug: "cafe-and-rnb" + suffix,
    content: { rendered: "<p>A <strong>review</strong><br>Next line.</p><script>alert(1)</script><p>Encore &amp; more.</p>" },
    date_gmt: "2022-09-02T07:08:09",
    featured_media: termId + 2,
    artist: [termId],
    genre: [termId + 3],
    release_type: [termId + 4],
    tags: [termId + 5],
    acf: {
      music_rating: "38.7", music_favorite: "true", music_notes: "Great &amp; loud", music_tracks: [
        { disc_number: 2, track_number: 1, title: "An &#8217;Intro&#8217;", duration_ms: 12000, explicit: "1", spotify_id: "track", highlight: "1" },
        { disc_number: 2, track_number: 2, title: "Second", highlight: "0" },
      ],
      music_length_ms: "24000", music_avg_track_ms: 12000, music_explicit: true, music_total_tracks: "2",
      listen_count: 3, spotify_album_id: "listened" + suffix, spotify_album_url: "https://open.spotify.com/album/listened",
      lastfm_url: "https://www.last.fm/music/Artist/Cafe", mbid: "mbid",
      music_release_date: "16/07/1991", music_listened_at: "20220901",
    },
    _embedded: { "wp:featuredmedia": [{ id: termId + 2, source_url: "https://legacy.example/cover.jpg" }] },
  };
  const responses: Record<string, unknown[]> = {
    artist: [{ id: termId, slug: "artist-friend", name: "Artist &amp; Friend", acf: { image: termId + 6 } }],
    genre: [{ id: termId + 3, slug: "art-pop" + suffix, name: "Art Pop" }],
    release_type: [{ id: termId + 4, slug: "ep", name: "EP" }],
    posts: [post],
    categories: [],
    tags: [{ id: termId + 5, name: "Unreleased", slug: "unreleased" }],
    media: [{ id: termId + 6, source_url: "https://legacy.example/portrait.png" }],
  };
  const fetcher = vi.fn<typeof fetch>(async (input) => {
    const endpoint = new URL(String(input)).pathname.split("/").at(-1) ?? "";
    return Response.json(responses[endpoint], { headers: { "X-WP-TotalPages": "1" } });
  });
  return { wordpress: { url: wordpressUrl, fetch: fetcher }, post };
}

describe("legacy import", () => {
  it("maps SCF fields, taxonomies, dates, track highlights, entities and review text", async () => {
    const { wordpress, post } = wordpressFixture();
    const snapshot = await fetchWordPressCatalog(wordpress);
    const mapped = mapWordPressPost(post, snapshot);
    expect(mapped.values).toEqual({
      wpPostId: 101, title: "Café ♫ & R&B", slug: "cafe-and-rnb", status: "reviewed",
      reviewBody: "A review\nNext line.\n\nEncore & more.", rating: 39,
      favorite: true, notes: "Great & loud", releaseType: "ep", unreleased: true, explicit: true,
      totalTracks: 2, lengthMs: 24000, avgTrackMs: 12000, listenCount: 3,
      releaseDate: "1991-07-16", releaseYear: 1991,
      firstListenedAt: new Date("2022-09-01"), lastListenedAt: new Date("2022-09-01"),
      spotifyId: "listened", spotifyUrl: "https://open.spotify.com/album/listened",
      lastfmUrl: "https://www.last.fm/music/Artist/Cafe", mbid: "mbid", coverUrl: "https://legacy.example/cover.jpg",
    });
    expect(mapped.artistIds).toEqual([100]);
    expect(mapped.genreIds).toEqual([103]);
    expect([...mapped.tracklist.values()]).toMatchObject([
      { discNumber: 2, trackNumber: 1, title: "An ’Intro’", explicit: true, highlight: true },
      { discNumber: 2, trackNumber: 2, highlight: false },
    ]);
    const pending = mapWordPressPost({ ...post, content: { rendered: "<p>&nbsp;</p>" }, acf: {} }, snapshot);
    expect(pending.values.status).toBe("pending_review");
    expect(pending.listenedAt?.toISOString()).toBe("2022-09-02T07:08:09.000Z");
    const zero = mapWordPressPost({ ...post, content: undefined, acf: { music_rating: 0 } }, snapshot);
    expect(zero.values).toMatchObject({ rating: 0, status: "reviewed" });
    const perfect = mapWordPressPost({ ...post, acf: { music_rating: "100" } }, snapshot);
    expect(perfect.values.rating).toBe(100);
    const invalid = mapWordPressPost({ ...post, acf: { music_rating: "100.1" } }, snapshot);
    expect(invalid.values.rating).toBeUndefined();
  });

  it("rejects cleartext WordPress credentials before making a request", async () => {
    const fetcher = vi.fn<typeof fetch>();
    await expect(fetchWordPressCatalog({
      url: "http://legacy.example", username: "fixture", appPassword: "fixture", fetch: fetcher,
    })).rejects.toThrow("credentials require an HTTPS URL");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("paginates, retries a throttled request and resolves numeric media IDs in batches", async () => {
    const terms = Array.from({ length: 101 }, (_, index) => ({
      id: index + 1, name: `Artist ${index}`, slug: `artist-${index}`, acf: { image: index + 200 },
    }));
    let attempts = 0;
    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input));
      expect(url.pathname).toMatch(/^\/site\/wp-json\/wp\/v2\//);
      expect(new Headers(init?.headers).get("authorization")).toBe("Basic dXNlcjpwYXNz");
      expect(url.searchParams.get("per_page")).toBe("100");
      const page = Number(url.searchParams.get("page"));
      if (url.pathname.endsWith("/artist")) {
        return Response.json(terms.slice((page - 1) * 100, page * 100), { headers: { "X-WP-TotalPages": "2" } });
      }
      if (url.pathname.endsWith("/posts")) {
        expect(url.searchParams.has("_embed")).toBe(true);
        if (++attempts === 1) return new Response(null, { status: 429, headers: { "Retry-After": "0" } });
        return Response.json([{ id: page }], { headers: { "X-WP-TotalPages": "2" } });
      }
      if (url.pathname.endsWith("/media")) {
        const ids = url.searchParams.get("include")?.split(",") ?? [];
        return Response.json(ids.map((id) => ({ id: Number(id), source_url: `https://legacy.example/${id}.jpg` })),
          { headers: { "X-WP-TotalPages": "1" } });
      }
      return Response.json([]);
    });

    const snapshot = await fetchWordPressCatalog({ url: wordpressUrl, username: "user", appPassword: "pass", fetch: fetcher });
    expect(attempts).toBe(3);
    expect(snapshot.posts.map(({ id }) => id)).toEqual([1, 2]);
    expect(snapshot.artists).toHaveLength(101);
    expect(snapshot.media.size).toBe(101);
    expect(fetcher.mock.calls.filter(([url]) => new URL(String(url)).pathname.endsWith("/media"))
      .map(([url]) => new URL(String(url)).searchParams.get("include")?.split(",").length)).toEqual([100, 1]);
  });

  it("reads only unposted SQLite albums and keeps exact cached playcounts", async () => {
    const { path } = await makeTrackerFile([
      { id: "queued", title: "Queued Album" }, { id: "posted", title: "Already posted", posted: true },
    ]);
    const result = await readTrackerCatalog(path);
    expect(result.queued).toMatchObject([{
      values: { spotifyId: "queued", title: "Queued Album", status: "listen_to", releaseType: "ep" },
      artists: [{ name: "Artist & Friend" }],
    }]);
    expect(result.playcounts).toEqual(new Map([["queued", 9_007_199_254_740_993n]]));
    const sqlite = new DatabaseSync(path);
    try {
      sqlite.exec("alter table album_metadata_cache drop column lastfm_playcount");
    } finally {
      sqlite.close();
    }
    expect((await readTrackerCatalog(path)).playcounts.size).toBe(0);
  });

  it("previews one WordPress post and one queued row without using PostgreSQL or media storage", async () => {
    const { wordpress } = wordpressFixture();
    const { directory, path } = await makeTrackerFile([
      { id: "queued-first", title: "First" }, { id: "queued-second", title: "Second" },
    ]);
    const mediaDir = join(directory, "media");
    vi.stubEnv("MEDIA_DIR", mediaDir);
    const summary = await runLegacyImport({ wordpress, sqlitePath: path, dryRun: true, limit: 1, enqueueEmbed: true });
    expect(summary).toEqual({
      artists: 1, genres: 1, albumsImported: 1, albumsUpdated: 0, queuedImported: 1,
      listenEventsSeeded: 0, mediaDownloaded: 0, vectorsComputed: 0,
    });
    expect(fetchRemoteImage).not.toHaveBeenCalled();
    expect(await readdir(directory)).toEqual(["tracker.sqlite"]);
  });

  it("caches same-origin LAN WordPress artwork when public fetch blocks it, and still blocks other origins", async () => {
    const directory = await mkdtemp(join(tmpdir(), "albumlog-media-"));
    temporaryPaths.push(directory);
    vi.stubEnv("MEDIA_DIR", directory);
    vi.mocked(fetchRemoteImage).mockRejectedValue(new Error("Artwork requires an HTTPS URL on the default port."));
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    const fetcher = vi.fn<typeof fetch>(async (_input, init) => {
      expect(init?.redirect).toBe("error");
      return new Response(jpeg, { status: 200, headers: { "content-length": String(jpeg.length) } });
    });

    const first = await cacheWordPressImage("http://10.17.3.90:8080/wp-content/uploads/cover.jpg", "http://10.17.3.90:8080", fetcher);
    expect(first.downloaded).toBe(true);
    expect(first.path).toMatch(/^wordpress-[0-9a-f]{64}\.jpg$/);
    expect(fetcher).toHaveBeenCalledTimes(1);

    const second = await cacheWordPressImage("http://10.17.3.90:8080/wp-content/uploads/cover.jpg", "http://10.17.3.90:8080", fetcher);
    expect(second).toEqual({ path: first.path, downloaded: false });
    expect(fetcher).toHaveBeenCalledTimes(1);

    await expect(
      cacheWordPressImage("http://10.17.3.91:8080/wp-content/uploads/other.jpg", "http://10.17.3.90:8080", fetcher),
    ).rejects.toThrow("HTTPS URL");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

const databaseUrl = process.env.ALBUMLOG_TEST_LEGACY_DATABASE_URL;

describe.skipIf(!databaseUrl)("legacy import with PostgreSQL", () => {
  it("imports archived and queued albums once, preserves reviewed albums, and builds the graph", async () => {
    const termId = randomInt(10_000, 1_000_000_000);
    const suffix = "-" + randomUUID();
    const { wordpress, post } = wordpressFixture(termId, suffix);
    const { directory, path } = await makeTrackerFile([
      { id: post.acf.spotify_album_id, title: "Archive duplicate" },
      { id: "reviewed" + suffix, title: "Stale queued title" },
      { id: "queued" + suffix, title: "New queue album" },
      { id: "posted" + suffix, title: "Already posted", posted: true },
    ]);
    addTrackerHistory(path, post.acf.spotify_album_id);
    vi.stubEnv("MEDIA_DIR", join(directory, "media"));
    vi.mocked(fetchRemoteImage).mockResolvedValue(Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    const tokensPath = join(directory, "tokens.json");
    await writeFile(tokensPath, JSON.stringify({ access_token: "fixture-access", refresh_token: "fixture-refresh" }));
    const pool = new Pool({ connectionString: databaseUrl });
    const db = drizzle(pool, { schema });
    const spotifyIds = [post.acf.spotify_album_id, "reviewed" + suffix, "queued" + suffix, "posted" + suffix];
    const [earlierToken] = await db.select().from(appSettings).where(eq(appSettings.key, "spotify_tokens"));
    const index = db.select({ id: albums.id }).from(albums).where(inArray(albums.spotifyId, spotifyIds));
    try {
      await db.insert(albums).values({
        title: "Existing review", status: "reviewed", rating: 95, reviewBody: "Keep me",
        slug: "reviewed" + suffix, spotifyId: "reviewed" + suffix,
      });
      const options = { wordpress, db, sqlitePath: path, spotifyTokensPath: tokensPath, enqueueEmbed: true };
      expect(await runLegacyImport(options)).toMatchObject({
        artists: 1, genres: 1, albumsImported: 1, albumsUpdated: 1, queuedImported: 1,
        listenEventsSeeded: 3, mediaDownloaded: 2, vectorsComputed: 3,
      });
      const [currentToken] = await db.select().from(appSettings).where(eq(appSettings.key, "spotify_tokens"));
      expect(currentToken?.value).toEqual(earlierToken?.value ?? {
        accessToken: "fixture-access", refreshToken: "fixture-refresh", expiresAt: 0, scope: "",
      });
      await writeFile(tokensPath, JSON.stringify({ access_token: "changed-access", refresh_token: "changed-refresh" }));
      expect(Object.values(await runLegacyImport(options))).toEqual(Array(8).fill(0));
      expect(fetchRemoteImage).toHaveBeenCalledTimes(2);
      expect((await db.select().from(appSettings).where(eq(appSettings.key, "spotify_tokens")))[0]).toEqual(currentToken);

      const rows = await db.select().from(albums).where(inArray(albums.spotifyId, spotifyIds));
      expect(rows).toHaveLength(3);
      const archive = rows.find((album) => album.wpPostId === post.id)!;
      const queued = rows.find((album) => album.spotifyId === "queued" + suffix)!;
      expect(archive).toMatchObject({ status: "reviewed", title: "Café ♫ & R&B", lastfmPlaycount: 9_007_199_254_740_993n, rating: 39 });
      await db.update(albums).set({ rating: null }).where(eq(albums.id, archive.id));
      expect(await runLegacyImport(options)).toMatchObject({ albumsUpdated: 1 });
      expect((await db.select({ rating: albums.rating }).from(albums).where(eq(albums.id, archive.id)))[0]?.rating).toBe(39);
      expect(queued).toMatchObject({ status: "listen_to", lastfmPlaycount: 9_007_199_254_740_993n });
      expect(rows.find((album) => album.spotifyId === "reviewed" + suffix)).toMatchObject({
        status: "reviewed", reviewBody: "Keep me", rating: 95, title: "Existing review",
      });
      expect(await db.select().from(jobs).where(and(eq(jobs.type, "embed_audio"),
        inArray(sql`${jobs.payload}->>'albumId'`, rows.map(({ id }) => id)),
      ))).toHaveLength(3);
      expect(archive.metadataVec).toHaveLength(384);
      expect(archive.coverPath).toMatch(/^wordpress-.*\.jpg$/);
      expect((await db.select().from(artists).where(eq(artists.wpTermId, termId)))[0]?.imagePath).toMatch(/^wordpress-.*\.jpg$/);
      expect(await db.select().from(albumArtists).where(inArray(albumArtists.albumId, [archive.id, queued.id]))).toHaveLength(2);
      expect(await db.select().from(albumGenres).where(eq(albumGenres.albumId, archive.id))).toHaveLength(1);
      expect(await db.select().from(tracks).where(eq(tracks.albumId, archive.id)).orderBy(tracks.trackNumber))
        .toMatchObject([{ highlight: true }, { highlight: false }]);
      expect(archive).toMatchObject({
        listenCount: 3, firstListenedAt: new Date("2022-09-01T16:30:00Z"), lastListenedAt: new Date("2025-02-01T07:00:00Z"),
      });
      expect(await db.select().from(listenEvents).where(eq(listenEvents.albumId, archive.id)).orderBy(listenEvents.listenedAt))
        .toMatchObject([
          { source: "spotify", listenedAt: new Date("2022-09-01T16:30:00Z") },
          { source: "spotify", listenedAt: new Date("2024-02-01T06:00:00Z") },
          { source: "spotify", listenedAt: new Date("2025-02-01T07:00:00Z") },
        ]);
      expect(await db.select().from(albumSimilarityEdges).where(and(
        eq(albumSimilarityEdges.sourceAlbumId, archive.id), eq(albumSimilarityEdges.targetAlbumId, queued.id),
        eq(albumSimilarityEdges.mode, "metadata"), eq(albumSimilarityEdges.includeHidden, false),
      ))).toHaveLength(1);
      post.acf.music_tracks.push({ disc_number: 2, track_number: 3, title: "Missing track", highlight: "1" });
      expect(await runLegacyImport(options)).toMatchObject({ albumsUpdated: 1, listenEventsSeeded: 0 });
      expect(await db.select().from(tracks).where(eq(tracks.albumId, archive.id)).orderBy(tracks.trackNumber))
        .toMatchObject([{ highlight: true }, { highlight: false }, { title: "Missing track", highlight: false }]);
      await db.update(albums).set({
        title: "Editor title", rating: 95, favorite: false, reviewBody: "Editor review", notes: "Editor notes",
        lockedFields: { title: true, artists: true, genres: true, tracks: true },
      }).where(eq(albums.id, archive.id));
      await db.update(tracks).set({ highlight: sql`not ${tracks.highlight}` })
        .where(and(eq(tracks.albumId, archive.id), inArray(tracks.trackNumber, [1, 2])));
      await db.delete(albumArtists).where(eq(albumArtists.albumId, archive.id));
      await db.delete(albumGenres).where(eq(albumGenres.albumId, archive.id));
      post.acf.music_release_date = "16/07/2011";
      expect(await runLegacyImport(options)).toMatchObject({ albumsUpdated: 1, listenEventsSeeded: 0, vectorsComputed: 1 });
      const [edited] = await db.select().from(albums).where(eq(albums.id, archive.id));
      expect(edited).toMatchObject({
        title: "Editor title", rating: 95, favorite: false, reviewBody: "Editor review", notes: "Editor notes",
        status: "reviewed", releaseYear: 2011,
      });
      expect(edited.metadataVec).toHaveLength(384);
      expect(edited.metadataVec).not.toEqual(archive.metadataVec);
      expect(await db.$count(albumArtists, eq(albumArtists.albumId, archive.id))).toBe(0);
      expect(await db.$count(albumGenres, eq(albumGenres.albumId, archive.id))).toBe(0);
      expect(await db.select().from(tracks).where(eq(tracks.albumId, archive.id)).orderBy(tracks.trackNumber))
        .toMatchObject([{ highlight: false }, { highlight: true }, { highlight: false }]);
    } finally {
      const importedIds = (await index).map(({ id }) => id);
      await db.delete(jobs).where(and(eq(jobs.type, "embed_audio"), inArray(sql`${jobs.payload}->>'albumId'`, importedIds)));
      await db.delete(albumSimilarityEdges).where(or(
        inArray(albumSimilarityEdges.sourceAlbumId, importedIds), inArray(albumSimilarityEdges.targetAlbumId, importedIds),
      ));
      await db.delete(schema.albumSimilarityCoverage).where(inArray(schema.albumSimilarityCoverage.albumId, importedIds));
      await db.delete(albums).where(inArray(albums.spotifyId, spotifyIds));
      await db.delete(artists).where(eq(artists.wpTermId, termId));
      await db.delete(genres).where(eq(genres.wpTermId, termId + 3));
      if (!earlierToken) await db.delete(appSettings).where(eq(appSettings.key, "spotify_tokens"));
      await pool.end();
    }
  });
});
