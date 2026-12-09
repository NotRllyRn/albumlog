import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getDatabase } from "@/db";
import { albums, artists, externalDiscoveryCache, genres, jobs } from "@/db/schema";
import { albumPatch, toAlbumDraft } from "@/components/admin/album-draft";
import type { AlbumDetail } from "@/lib/admin-cms";
import { patchAlbumInput } from "@/lib/cms-input";
import { applyProviderUpdate } from "@/lib/field-locks";
import { maxImageBytes } from "@/lib/media";
import { normalizeYouTubeUrl } from "@/lib/youtube";

import * as audioSource from "./albums/[id]/audio-source/route";
import * as refresh from "./albums/[id]/refresh/route";
import * as album from "./albums/[id]/route";
import * as youtubeSearch from "./albums/[id]/youtube-search/route";
import * as albumList from "./albums/route";
import * as artist from "./artists/[id]/route";
import * as artistList from "./artists/route";
import * as genre from "./genres/[id]/route";
import * as genreList from "./genres/route";
import * as upload from "./media/upload/route";

const { session } = vi.hoisted(() => ({ session: { signedIn: false } }));

vi.mock("@/lib/auth", async (importOriginal) => {
  const auth = await importOriginal<typeof import("@/lib/auth")>();
  return {
    ...auth,
    requireAdminApi: async () => session.signedIn ? null : auth.adminJson({ error: "Authentication required." }, 401),
  };
});

const origin = "http://albumlog.test";
const context = (id: string) => ({ params: Promise.resolve({ id }) });
const videoId = "abc123DEF_9";
const videoUrl = `https://www.youtube.com/watch?v=${videoId}`;

function request(method: string, path: string, data?: unknown, headers?: HeadersInit) {
  const options = new Headers({ Origin: origin });
  const body = data instanceof FormData ? data : data === undefined ? undefined : JSON.stringify(data);
  if (typeof body === "string") options.set("Content-Type", "application/json");
  new Headers(headers).forEach((value, key) => options.set(key, value));
  return new Request(origin + "/api/admin" + path, { method, headers: options, body });
}

beforeEach(() => {
  session.signedIn = false;
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("CMS route guards and input validation", () => {
  it("accepts local track previews and rejects malformed local paths", () => {
    const id = randomUUID();
    const parse = (previewUrl: string) => patchAlbumInput.safeParse({
      tracks: [{ id, title: "Track", trackNumber: 1, previewUrl }],
    });
    expect(parse(`/api/previews/${id}.webm`).success).toBe(true);
    expect(parse(`/api/previews/../${id}.webm`).success).toBe(false);
  });

  it("guards every CMS route when signed out", async () => {
    const id = context(randomUUID());
    const get = request("GET", "/albums");
    const post = request("POST", "/albums", {});
    const patch = request("PATCH", "/albums", {});
    const remove = request("DELETE", "/albums");
    const responses = await Promise.all([
      albumList.GET(get), albumList.POST(post), album.GET(get, id), album.PATCH(patch, id), album.DELETE(remove, id),
      artistList.GET(get), artistList.POST(post), artist.GET(get, id), artist.PATCH(patch, id), artist.DELETE(remove, id),
      genreList.GET(get), genreList.POST(post), genre.PATCH(patch, id), genre.DELETE(remove, id),
      refresh.POST(post, id), upload.POST(post), audioSource.POST(post, id), youtubeSearch.POST(post, id),
    ]);
    for (const response of responses) {
      expect(response.status).toBe(401);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
  });

  it("rejects cross-origin access and non-JSON mutations", async () => {
    session.signedIn = true;
    const id = context(randomUUID());
    const cross = { Origin: "https://another-site.test" };
    expect((await albumList.GET(request("GET", "/albums", undefined, cross))).status).toBe(403);
    expect((await albumList.POST(request("POST", "/albums", { title: "Album" }, cross))).status).toBe(403);
    expect((await artist.DELETE(request("DELETE", "/artists", undefined, cross), id)).status).toBe(403);
    expect((await refresh.POST(request("POST", "/albums/refresh", undefined, cross), id)).status).toBe(403);
    expect((await upload.POST(request("POST", "/media/upload", new FormData(), cross))).status).toBe(403);
    expect((await albumList.POST(request("POST", "/albums", {}, { "Content-Type": "text/plain" }))).status).toBe(415);
    expect((await genre.PATCH(request("PATCH", "/genres", {}, { "Content-Type": "text/plain" }), id)).status).toBe(415);
    expect((await upload.POST(request("POST", "/media/upload", {}))).status).toBe(415);
  });

  it("reports malformed IDs, JSON and relational fields before fetching data", async () => {
    session.signedIn = true;
    const invalid = context(`${randomUUID()}\n`);
    const get = request("GET", "/albums");
    const patch = request("PATCH", "/albums", {});
    const remove = request("DELETE", "/albums");
    const responses = await Promise.all([
      album.GET(get, invalid), artist.GET(get, invalid),
      album.PATCH(patch, invalid), artist.PATCH(patch, invalid), genre.PATCH(patch, invalid),
      album.DELETE(remove, invalid), artist.DELETE(remove, invalid), genre.DELETE(remove, invalid),
      refresh.POST(request("POST", "/albums/refresh"), invalid),
      albumList.GET(request("GET", "/albums?status=unknown&page=-1")),
      albumList.POST(request("POST", "/albums", { title: "" })),
      albumList.POST(request("POST", "/albums", { title: "Test", artists: [{ id: "bad" }] })),
      albumList.POST(request("POST", "/albums", { title: "Test", rating: 101 })),
      albumList.POST(request("POST", "/albums", { title: "Test", rating: 39.5 })),
      albumList.POST(request("POST", "/albums", { title: "Test", totalTracks: 2147483647 })),
      albumList.POST(request("POST", "/albums", { title: "Test", coverPath: "../cover.jpg" })),
      albumList.POST(request("POST", "/albums", { title: "Test", lockedFields: { rating: true } })),
      albumList.POST(request("POST", "/albums", {
        title: "Test", tracks: [{ title: "One", trackNumber: 1 }, { title: "Two", trackNumber: 1 }],
      })),
      artistList.POST(request("POST", "/artists", { name: "Test", imageUrl: "javascript:alert(1)" })),
      genreList.POST(request("POST", "/genres", { name: "Test", colorToken: "red;foo" })),
      albumList.POST(new Request(origin + "/api/admin/albums", {
        method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: "{",
      })),
    ]);
    expect(responses.every((response) => response.status === 400)).toBe(true);
  });

  it.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1, "123"])(
    "rejects invalid Last.fm listener count %s",
    async (lastfmPlaycount) => {
      session.signedIn = true;
      const response = await album.PATCH(request("PATCH", "/albums", { lastfmPlaycount }), context(randomUUID()));
      expect(response.status).toBe(400);
    },
  );

  it("rejects NUL characters in catalog text before querying PostgreSQL", async () => {
    session.signedIn = true;
    const nul = "Text\u0000";
    const responses = await Promise.all([
      albumList.GET(request("GET", "/albums?search=Text%00")),
      albumList.POST(request("POST", "/albums", { title: nul })),
      albumList.POST(request("POST", "/albums", { title: "Test", notes: nul })),
      albumList.POST(request("POST", "/albums", { title: "Test", reviewBody: nul })),
      albumList.POST(request("POST", "/albums", { title: "Test", spotifyId: nul })),
      albumList.POST(request("POST", "/albums", { title: "Test", coverUrl: "https://example.test/cover.png\u0000" })),
      albumList.POST(request("POST", "/albums", { title: "Test", artists: [{ name: "Artist", role: nul }] })),
      albumList.POST(request("POST", "/albums", { title: "Test", genres: [nul] })),
      albumList.POST(request("POST", "/albums", { title: "Test", tracks: [{ title: nul, trackNumber: 1 }] })),
      artistList.POST(request("POST", "/artists", { name: nul })),
      genreList.POST(request("POST", "/genres", { name: nul })),
    ]);
    expect(responses.map((response) => response.status)).toEqual(responses.map(() => 400));
  });

  it("validates multipart image bytes and bounds the body and file size", async () => {
    session.signedIn = true;
    const directory = await mkdtemp(join(tmpdir(), "albumlog-upload-test-"));
    vi.stubEnv("MEDIA_DIR", directory);
    function image(content: BlobPart) {
      const form = new FormData();
      form.set("file", new File([content], "cover.png", { type: "image/png" }));
      return upload.POST(request("POST", "/media/upload", form));
    }

    try {
      expect((await image("not a PNG")).status).toBe(400);
      expect((await image(new Uint8Array(maxImageBytes + 1))).status).toBe(413);
      expect((await image(new Uint8Array(maxImageBytes + 128 * 1024))).status).toBe(413);
      const duplicate = new FormData();
      duplicate.append("file", new File(["one"], "one.png"));
      duplicate.append("file", new File(["two"], "two.png"));
      expect((await upload.POST(request("POST", "/media/upload", duplicate))).status).toBe(400);

      const atLimit = new Uint8Array(maxImageBytes);
      atLimit.set([0xff, 0xd8, 0xff, 0xe0]);
      const response = await image(atLimit);
      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({ path: expect.stringMatching(/\.jpg$/), url: expect.stringMatching(/^\/api\/media\//) });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("cancels a streaming upload at the first excess file byte before the multipart body ends", async () => {
    session.signedIn = true;
    const boundary = "albumlog-upload-test";
    const header = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="cover.jpg"\r\n\r\n`);
    const block = Buffer.alloc(64 * 1024);
    const chunks = [header, ...Array<Buffer>(maxImageBytes / block.length).fill(block), Buffer.of(1)];
    const cancel = vi.fn();
    let index = 0;
    const body = new ReadableStream({
      pull(controller) {
        if (index < chunks.length) controller.enqueue(chunks[index++]);
      },
      cancel,
    });
    const init = {
      method: "POST",
      headers: { Origin: origin, "Content-Type": `multipart/form-data; boundary=${boundary}` },
      body,
      duplex: "half",
    };
    const response = await upload.POST(new Request(origin + "/api/admin/media/upload", init));
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: "Images must be 8 MiB or smaller." });
    expect(cancel).toHaveBeenCalledOnce();
  });
});

describe("Admin YouTube audio routes", () => {
  it("normalizes watch, share, and YouTube Music links", () => {
    for (const url of [
      videoUrl,
      `https://youtube.com/watch?v=${videoId}#t=5`,
      ` https://youtu.be/${videoId}?si=sharing `,
      `https://music.youtube.com/watch?v=${videoId}&list=related`,
    ]) {
      expect(normalizeYouTubeUrl(url)).toBe(videoUrl);
    }
  });

  it.each([
    "http://youtu.be/abc123DEF_9",
    "https://youtu.be/abc123DEF_9/other",
    "https://youtube.com.evil.test/watch?v=abc123DEF_9",
    "https://youtube.com@evil.test/watch?v=abc123DEF_9",
    "https://evil.test@youtube.com/watch?v=abc123DEF_9",
    "https://youtube.com:8080/watch?v=abc123DEF_9",
    "https://youtube.com/watch?v=abc123DEF_9&v=abcdefghijk",
    "https://youtube.com/watch?v=abc123DEF_9%0A",
    "https://youtube.com/playlist?list=abcdefghijk",
    "https://youtube.com/watch?v=short",
    "javascript:alert(1)",
  ])("rejects an unsupported YouTube URL %s", async (url) => {
    session.signedIn = true;
    expect(normalizeYouTubeUrl(url)).toBeNull();
    const response = await audioSource.POST(request("POST", "/albums/audio-source", { url }), context(randomUUID()));
    expect(response.status).toBe(400);
  });

  it("guards origin and validates search and override input before calling the sidecar", async () => {
    session.signedIn = true;
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const id = context(randomUUID());
    const crossOrigin = { Origin: "https://another-site.test" };
    for (const route of [audioSource, youtubeSearch]) {
      expect((await route.POST(request("POST", "/albums", {}, crossOrigin), id)).status).toBe(403);
      expect((await route.POST(request("POST", "/albums", {}), context("invalid"))).status).toBe(400);
    }
    for (const query of [" ", "a".repeat(201), "a\0b", 42]) {
      expect((await youtubeSearch.POST(request("POST", "/albums/youtube-search", { query }), id)).status).toBe(400);
    }
    const invalid = await audioSource.POST(request("POST", "/albums/audio-source", {
      url: videoUrl, reembed: "false",
    }), id);
    expect(invalid.status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("proxies a trimmed search and builds trusted video links from validated IDs", async () => {
    session.signedIn = true;
    vi.stubEnv("EMBEDDER_URL", "http://embedder:8100/");
    const result = { videoId, title: "八方來財", channel: "攬佬", durationSeconds: 180 };
    const fetch = vi.fn().mockResolvedValue(Response.json({ results: [{ ...result, url: "https://example.test" }] }));
    vi.stubGlobal("fetch", fetch);
    const response = await youtubeSearch.POST(
      request("POST", "/albums/youtube-search", { query: "  攬佬 八方來財  " }), context(randomUUID()),
    );
    expect(fetch).toHaveBeenCalledWith("http://embedder:8100/search-youtube", expect.objectContaining({
      method: "POST", body: JSON.stringify({ query: "攬佬 八方來財" }), signal: expect.any(AbortSignal),
    }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      results: [{
        ...result,
        kind: "video",
        playlistId: null,
        trackCount: null,
        url: videoUrl,
        thumbnailUrl: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
      }],
    });
    expect(normalizeYouTubeUrl("https://music.youtube.com/playlist?list=OLAK5uy_k1234567890")).toBe(
      "https://www.youtube.com/playlist?list=OLAK5uy_k1234567890",
    );
  });

  it("reports an offline embedder and malformed upstream results", async () => {
    session.signedIn = true;
    const search = () => youtubeSearch.POST(request("POST", "/albums/youtube-search", { query: "Album" }), context(randomUUID()));
    vi.stubEnv("EMBEDDER_URL", undefined);
    const unconfigured = await search();
    expect(unconfigured.status).toBe(503);
    expect((await unconfigured.json()).error).toMatch(/embedder is offline/i);

    vi.stubEnv("EMBEDDER_URL", "http://embedder:8100");
    const fetch = vi.fn().mockRejectedValueOnce(new TypeError("Connection refused"))
      .mockResolvedValueOnce(Response.json({ results: [{ videoId: "<bad>", title: "Unsafe" }] }));
    vi.stubGlobal("fetch", fetch);
    expect((await search()).status).toBe(503);
    expect((await search()).status).toBe(502);
  });
});

// Use a separate migrated database so the dashboard fixtures can run in parallel.
const testDatabaseUrl = process.env.ALBUMLOG_TEST_CMS_DATABASE_URL;

describe.skipIf(!testDatabaseUrl)("CMS routes with PostgreSQL", () => {
  const albumIds: string[] = [];
  const artistIds: string[] = [];
  const genreIds: string[] = [];
  const key = randomUUID().slice(0, 8);

  beforeEach(() => {
    vi.stubEnv("DATABASE_URL", testDatabaseUrl);
    session.signedIn = true;
  });

  afterAll(async () => {
    vi.stubEnv("DATABASE_URL", testDatabaseUrl);
    const { db, pool } = getDatabase();
    try {
      if (albumIds.length) {
        await db.delete(jobs).where(inArray(sql<string>`${jobs.payload}->>'albumId'`, albumIds));
        await db.delete(albums).where(inArray(albums.id, albumIds));
      }
      if (artistIds.length) await db.delete(artists).where(inArray(artists.id, artistIds));
      if (genreIds.length) await db.delete(genres).where(inArray(genres.id, genreIds));
    } finally {
      await pool.end();
      vi.unstubAllEnvs();
    }
  });

  it("saves and clears an override without losing metadata, and reuses a pending or failed audio job", async () => {
    const { db } = getDatabase();
    const providerMeta = { discogs: { id: "301" }, spotify: { id: "existing" } };
    const [created] = await db.insert(albums).values({
      title: "Manual audio", slug: `manual-audio-${key}`, providerMeta,
    }).returning({ id: albums.id });
    albumIds.push(created.id);
    const id = context(created.id);
    const post = (data: object, target = id) => audioSource.POST(request("POST", "/albums/audio-source", data), target);
    const audioJobs = () => db.select().from(jobs).where(and(
      eq(jobs.type, "embed_audio"), sql`${jobs.payload}->>'albumId' = ${created.id}`,
    ));
    const storedMetadata = async () => (await db.select({ providerMeta: albums.providerMeta })
      .from(albums).where(eq(albums.id, created.id)))[0].providerMeta;

    expect((await post({ url: videoUrl }, context(randomUUID()))).status).toBe(404);
    const silent = await post({ url: `https://youtu.be/${videoId}?si=sharing`, reembed: false });
    expect(silent.status).toBe(200);
    expect(await silent.json()).toEqual({ audioSourceUrl: videoUrl, queued: false });
    expect(await audioJobs()).toEqual([]);
    expect(await storedMetadata()).toEqual({ ...providerMeta, audioSourceUrl: videoUrl });
    const detail = await album.GET(request("GET", "/albums"), id);
    expect((await detail.json()).album.audioSourceUrl).toBe(videoUrl);

    const fetch = vi.fn().mockResolvedValue(Response.json({ status: "ok" }));
    vi.stubGlobal("fetch", fetch);
    vi.stubEnv("EMBEDDER_URL", "http://embedder:8100");
    const queued = await Promise.all([post({ url: videoUrl }), post({ url: videoUrl })]);
    for (const response of queued) {
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ audioSourceUrl: videoUrl, queued: true });
    }
    expect(fetch).toHaveBeenCalledWith("http://embedder:8100/jobs/wake", expect.objectContaining({ method: "POST" }));
    const initialJobs = await audioJobs();
    expect(initialJobs).toHaveLength(1);
    const [pending] = initialJobs;
    await db.update(jobs).set({ status: "failed", attempts: 3, runAfter: new Date("2050-01-01"), lastError: "Bad video" })
      .where(eq(jobs.id, pending.id));

    const replacementUrl = "https://www.youtube.com/watch?v=abcdefghijk";
    expect((await post({ url: replacementUrl })).status).toBe(200);
    expect(await audioJobs()).toMatchObject([{ id: pending.id, status: "pending", attempts: 0, lastError: null }]);
    expect((await audioJobs())[0].runAfter.getTime()).toBeLessThanOrEqual(Date.now());

    for (const url of [null, "  "]) {
      const cleared = await post({ url });
      expect(await cleared.json()).toEqual({ audioSourceUrl: null, queued: false });
      expect(await storedMetadata()).toEqual(providerMeta);
      expect(await audioJobs()).toHaveLength(1);
    }
  });

  it("queues a follow-up when a worker already claimed the audio job", async () => {
    const { db } = getDatabase();
    const [created] = await db.insert(albums).values({ title: "Running audio", slug: `running-audio-${key}` })
      .returning({ id: albums.id });
    albumIds.push(created.id);
    const [running] = await db.insert(jobs).values({
      type: "embed_audio", status: "running", attempts: 1, payload: { albumId: created.id },
    }).returning({ id: jobs.id });
    vi.stubEnv("EMBEDDER_URL", undefined);
    const response = await audioSource.POST(request("POST", "/albums/audio-source", { url: videoUrl }), context(created.id));
    expect(response.status).toBe(200);

    const audioJobs = await db.select().from(jobs).where(and(
      eq(jobs.type, "embed_audio"), sql`${jobs.payload}->>'albumId' = ${created.id}`,
    ));
    expect(audioJobs).toHaveLength(2);
    expect(audioJobs).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: running.id, status: "running", attempts: 1 }),
      expect.objectContaining({ status: "pending", attempts: 0 }),
    ]));
  });

  it("creates manual albums and associations, assigns distinct slugs, filters and paginates", async () => {
    const payload = {
      title: `Unreleased ${key}`, artists: [`Vinyl Artist ${key}`], genres: [`Drone ${key}`],
      releaseType: "ep", releaseDate: "2026-12", unreleased: true, status: "pending_review",
      tracks: [{ title: "Intro", trackNumber: 1 }, { title: "Main", trackNumber: 2, highlight: true }],
    };
    const responses = await Promise.all([
      albumList.POST(request("POST", "/albums", payload)),
      albumList.POST(request("POST", "/albums", payload)),
    ]);
    expect(responses.map((response) => response.status)).toEqual([201, 201]);
    const [{ album: first }, { album: second }] = await Promise.all(responses.map((response) => response.json()));
    albumIds.push(first.id, second.id);
    artistIds.push(first.artists[0].id);
    genreIds.push(first.genres[0].id);
    expect(second.slug).not.toBe(first.slug);
    expect(first).toMatchObject({
      tracks: [{ title: "Intro", highlight: false }, { title: "Main", highlight: true }],
      lockedFields: { title: true, releaseDate: true, tracks: true, artists: true, genres: true },
    });
    expect(second.artists[0].id).toBe(first.artists[0].id);
    expect(second.genres[0].id).toBe(first.genres[0].id);

    const response = await albumList.GET(request("GET", `/albums?search=Vinyl%20Artist%20${key}&status=pending_review&limit=1&page=2`));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ albums: [expect.any(Object)], total: 2, page: 2, limit: 1 });

    const invalid = await album.PATCH(request("PATCH", "/albums", { title: "Rolled back", artists: [{ id: randomUUID() }] }), context(first.id));
    expect(invalid.status).toBe(400);
    const original = await album.GET(request("GET", "/albums"), context(first.id));
    expect((await original.json()).album.title).toBe(payload.title);
  });

  it("saves per-field locks, highlights, and review data and deduplicates provider refresh jobs", async () => {
    const response = await albumList.POST(request("POST", "/albums", {
      title: `Review me ${key}`, status: "pending_review", tracks: [{ title: "A", trackNumber: 1 }],
      lockedFields: { tracks: false },
    }));
    expect(response.status).toBe(201);
    const { album: created } = await response.json();
    albumIds.push(created.id);
    const id = context(created.id);
    const trackId = created.tracks[0].id;
    await getDatabase().db.update(albums).set({ coverPath: "provider.png" }).where(eq(albums.id, created.id));
    const coverUrl = "https://example.test/custom.jpg";
    const saved = await album.PATCH(request("PATCH", "/albums", {
      status: "reviewed", rating: 85, favorite: true, notes: "Vinyl", reviewBody: "**Good**", hidden: true,
      coverUrl, trackHighlights: { [trackId]: true },
    }), id);
    expect(saved.status).toBe(200);
    const { album: savedAlbum } = await saved.json();
    expect(savedAlbum).toMatchObject({
      status: "reviewed", rating: 85, favorite: true, notes: "Vinyl", reviewBody: "**Good**", hidden: true,
      coverUrl, coverPath: null,
      tracks: [{ id: trackId, highlight: true }],
    });
    expect(savedAlbum.lockedFields).toEqual({ title: true, coverUrl: true, coverPath: true });
    const provider = applyProviderUpdate(savedAlbum, { coverPath: "refreshed.png" }, savedAlbum.lockedFields);
    expect(provider.appliedFields).toEqual([]);
    expect(provider.updated).toMatchObject({ coverUrl, coverPath: null });

    const edited = await album.PATCH(request("PATCH", "/albums", {
      tracks: [{ id: trackId, title: "A remastered", trackNumber: 1 }], lockedFields: { title: false },
    }), id);
    expect(edited.status).toBe(200);
    expect((await edited.json()).album).toMatchObject({
      lockedFields: { tracks: true, coverUrl: true, coverPath: true },
      tracks: [{ id: trackId, highlight: true, title: "A remastered" }],
    });
    const queue = () => refresh.POST(request("POST", "/albums/refresh"), id);
    const queued = await Promise.all([queue(), queue()]);
    expect(queued.map((response) => response.status)).toEqual([202, 202]);
    const results = await Promise.all(queued.map((response) => response.json()));
    expect(results.map((result) => result.alreadyQueued).sort()).toEqual([false, true]);
    expect(results[0].jobId).toBe(results[1].jobId);
    expect(results[0].skippedLockedFields).toEqual(["coverUrl", "coverPath", "tracks"]);

    const unlocked = await album.PATCH(request("PATCH", "/albums", { unlockAll: true }), id);
    expect((await unlocked.json()).album.lockedFields).toEqual({});
    expect((await album.DELETE(request("DELETE", "/albums"), id)).status).toBe(200);
    expect((await album.GET(request("GET", "/albums"), id)).status).toBe(404);
    expect((await queue()).status).toBe(404);
  });

  it("saves, clears, and unlocks the Last.fm listener count", async () => {
    const created = await albumList.POST(request("POST", "/albums", { title: `Last.fm listeners ${key}` }));
    expect(created.status).toBe(201);
    const { album: original } = await created.json() as { album: AlbumDetail };
    albumIds.push(original.id);
    const id = context(original.id);
    const patch = (input: object) => album.PATCH(request("PATCH", "/albums", input), id);

    const lastfmPlaycount = Number.MAX_SAFE_INTEGER;
    const draft = toAlbumDraft(original);
    draft.lastfmPlaycount = lastfmPlaycount;
    draft.lockedFields = { ...draft.lockedFields, lastfmPlaycount: true };
    const saved = await patch(albumPatch(original, draft, false));
    expect(saved.status).toBe(200);
    expect((await saved.json()).album).toMatchObject({ lastfmPlaycount, lockedFields: { lastfmPlaycount: true } });

    const { db } = getDatabase();
    const [stored] = await db.select({ count: albums.lastfmPlaycount }).from(albums).where(eq(albums.id, original.id));
    expect(stored.count).toBe(BigInt(lastfmPlaycount));

    const legacyCount = BigInt(lastfmPlaycount) + 2n;
    await db.update(albums).set({ lastfmPlaycount: legacyCount }).where(eq(albums.id, original.id));
    const detail = await album.GET(request("GET", "/albums"), id);
    expect(detail.status).toBe(200);
    expect((await detail.json()).album.lastfmPlaycount).toBe(legacyCount.toString());

    const unlocked = await patch({ lockedFields: { lastfmPlaycount: false } });
    expect(unlocked.status).toBe(200);
    expect((await unlocked.json()).album.lockedFields).not.toHaveProperty("lastfmPlaycount");

    const cleared = await patch({ lastfmPlaycount: null });
    expect(cleared.status).toBe(200);
    expect((await cleared.json()).album).toMatchObject({
      lastfmPlaycount: null, lockedFields: { lastfmPlaycount: true },
    });
  });

  it("automatically locks manual provider IDs and refreshes metadata vectors on CMS writes", async () => {
    const { db } = getDatabase();
    const created = await albumList.POST(request("POST", "/albums", { title: `Vector ${key}`, discogsId: "301" }));
    const { album: original } = await created.json();
    albumIds.push(original.id);
    expect(original.lockedFields).toMatchObject({ discogsId: true });
    const stored = async () => (await db.select({ vector: albums.metadataVec }).from(albums).where(eq(albums.id, original.id)))[0].vector;
    const originalVector = await stored();
    expect(originalVector).toHaveLength(384);

    const patched = await album.PATCH(request("PATCH", "/albums", { notes: "Soft and blue", appleMusicId: "302" }), context(original.id));
    const { album: saved } = await patched.json();
    expect(saved.lockedFields).toMatchObject({ discogsId: true, appleMusicId: true });
    expect(await stored()).not.toEqual(originalVector);
  });

  it("queues metadata recomputation for every album linked to a renamed artist or genre", async () => {
    const { db } = getDatabase();
    const artistName = `Vector artist ${key}`;
    const genreName = `Vector genre ${key}`;
    const create = (title: string, links = {}) => albumList.POST(request("POST", "/albums", { title, ...links }));
    const { album: first } = await (await create(`Vector first ${key}`, { artists: [artistName], genres: [genreName] })).json();
    const artistId = first.artists[0].id;
    const genreId = first.genres[0].id;
    artistIds.push(artistId);
    genreIds.push(genreId);
    const { album: second } = await (await create(`Vector second ${key}`, { artists: [{ id: artistId }], genres: [{ id: genreId }] })).json();
    const { album: unrelated } = await (await create(`Vector unrelated ${key}`)).json();
    const ids = [first.id, second.id, unrelated.id];
    albumIds.push(...ids);
    const queued = () => db.select({ type: jobs.type, payload: jobs.payload }).from(jobs)
      .where(inArray(sql<string>`${jobs.payload}->>'albumId'`, ids));
    const expected = [first.id, second.id].map((albumId) => ({ type: "recompute_metadata_vec", payload: { albumId } }));

    expect((await artist.PATCH(request("PATCH", "/artists", { name: artistName }), context(artistId))).status).toBe(200);
    expect((await genre.PATCH(request("PATCH", "/genres", { name: genreName }), context(genreId))).status).toBe(200);
    expect(await queued()).toEqual([]);

    expect((await artist.PATCH(request("PATCH", "/artists", { name: `${artistName} renamed` }), context(artistId))).status).toBe(200);
    expect(await queued()).toEqual(expect.arrayContaining(expected));
    expect(await queued()).toHaveLength(2);
    await db.delete(jobs).where(inArray(sql<string>`${jobs.payload}->>'albumId'`, ids));

    expect((await genre.PATCH(request("PATCH", "/genres", { name: `${genreName} renamed` }), context(genreId))).status).toBe(200);
    expect(await queued()).toEqual(expect.arrayContaining(expected));
    expect(await queued()).toHaveLength(2);
  });

  it.each(["title", "artists"] as const)("invalidates discovery rows and empty results when %s change", async (field) => {
    const { db } = getDatabase();
    const title = `Discovery ${field} ${key}`;
    const { album: original } = await (await albumList.POST(request("POST", "/albums", { title }))).json();
    albumIds.push(original.id);
    await db.insert(externalDiscoveryCache).values({
      sourceAlbumId: original.id, provider: "lastfm", externalKey: "stale", title: "Stale album", artistName: "Stale artist",
    });
    await db.update(albums).set({ emptyDiscoveryFetchedAt: new Date() }).where(eq(albums.id, original.id));
    const cached = () => db.select().from(externalDiscoveryCache).where(eq(externalDiscoveryCache.sourceAlbumId, original.id));
    const albumContext = context(original.id);

    expect((await album.PATCH(request("PATCH", "/albums", { title, artists: [], notes: "Edited notes" }), albumContext)).status).toBe(200);
    expect(await cached()).toHaveLength(1);

    const change = field === "title" ? { title: `${title} renamed` } : { artists: [`Discovery artist ${key}`] };
    const patched = await album.PATCH(request("PATCH", "/albums", change), albumContext);
    expect(patched.status).toBe(200);
    const { album: updated } = await patched.json();
    artistIds.push(...updated.artists.map(({ id }: { id: string }) => id));
    expect(await cached()).toEqual([]);
    const [stored] = await db.select({ emptyDiscoveryFetchedAt: albums.emptyDiscoveryFetchedAt })
      .from(albums).where(eq(albums.id, original.id));
    expect(stored.emptyDiscoveryFetchedAt).toBeNull();
  });

  it("preserves same-name album artist and genre links, roles, and weights through editor saves", async () => {
    const { db } = getDatabase();
    const linkedArtists = await db.insert(artists).values([
      { slug: `artist-a-${key}`, name: `Shared artist ${key}` },
      { slug: `artist-b-${key}`, name: `Shared artist ${key}` },
    ]).returning();
    const linkedGenres = await db.insert(genres).values([
      { slug: `genre-a-${key}`, name: `Shared genre ${key}` },
      { slug: `genre-b-${key}`, name: `Shared genre ${key}` },
    ]).returning();
    artistIds.push(...linkedArtists.map(({ id }) => id));
    genreIds.push(...linkedGenres.map(({ id }) => id));

    const artistLinks = linkedArtists.map(({ id }, index) => ({ id, role: index === 0 ? "primary" : "guest" }));
    const genreLinks = linkedGenres.map(({ id }, index) => ({ id, weight: index === 0 ? 1 : 0.5 }));
    const created = await albumList.POST(request("POST", "/albums", {
      title: `Same-name links ${key}`, artists: artistLinks, genres: genreLinks,
    }));
    expect(created.status).toBe(201);
    const { album: original } = await created.json() as { album: AlbumDetail };
    albumIds.push(original.id);
    const draft = toAlbumDraft(original);
    draft.artists.push({ key: "new-artist", name: `New artist ${key}` });
    draft.genres.push({ key: "new-genre", name: `New genre ${key}` });
    const saved = await album.PATCH(request("PATCH", "/albums", albumPatch(original, draft, false)), context(original.id));
    expect(saved.status).toBe(200);
    const { album: updated } = await saved.json() as { album: AlbumDetail };
    artistIds.push(...updated.artists.filter(({ name }) => name === `New artist ${key}`).map(({ id }) => id));
    genreIds.push(...updated.genres.filter(({ name }) => name === `New genre ${key}`).map(({ id }) => id));
    expect(updated.artists).toMatchObject([...artistLinks, { name: `New artist ${key}` }]);
    expect(updated.genres).toHaveLength(3);
    expect(updated.genres).toEqual(expect.arrayContaining([
      ...genreLinks.map((link) => expect.objectContaining(link)),
      expect.objectContaining({ name: `New genre ${key}` }),
    ]));
  });

  it("lists, edits, and deletes artists and genres and rejects slug conflicts", async () => {
    const createdArtist = await artistList.POST(request("POST", "/artists", {
      name: `Artist ${key}`, imageUrl: "https://example.test/artist.png", mbid: "external-id",
    }));
    const createdGenre = await genreList.POST(request("POST", "/genres", { name: `Genre ${key}`, colorToken: "#ab4510" }));
    expect([createdArtist.status, createdGenre.status]).toEqual([201, 201]);
    const { artist: originalArtist } = await createdArtist.json();
    const { genre: originalGenre } = await createdGenre.json();
    artistIds.push(originalArtist.id);
    genreIds.push(originalGenre.id);
    const artistId = context(originalArtist.id);
    const genreId = context(originalGenre.id);

    expect(originalArtist.lockedFields).toEqual({ name: true, image: true, mbid: true });
    const changedArtist = await artist.PATCH(request("PATCH", "/artists", {
      lastfmUrl: "https://www.last.fm/music/artist", lockedFields: { image: false },
    }), artistId);
    expect((await changedArtist.json()).artist.lockedFields).toEqual({ name: true, mbid: true, lastfmUrl: true });
    expect((await artist.GET(request("GET", "/artists"), artistId)).status).toBe(200);
    expect((await artistList.GET(request("GET", "/artists"))).status).toBe(200);

    const changedGenre = await genre.PATCH(request("PATCH", "/genres", {
      name: "Renamed genre", colorToken: "warm-red",
    }), genreId);
    expect((await changedGenre.json()).genre).toMatchObject({ colorToken: "warm-red", slug: originalGenre.slug });
    const listed = await genreList.GET(request("GET", "/genres"));
    expect((await listed.json()).genres).toEqual(expect.arrayContaining([expect.objectContaining({ id: originalGenre.id })]));
    const conflict = await genreList.POST(request("POST", "/genres", { name: "Duplicate", slug: originalGenre.slug }));
    expect(conflict.status).toBe(409);

    expect((await artist.DELETE(request("DELETE", "/artists"), artistId)).status).toBe(200);
    expect((await genre.DELETE(request("DELETE", "/genres"), genreId)).status).toBe(200);
    expect((await artist.GET(request("GET", "/artists"), artistId)).status).toBe(404);
    expect((await genre.DELETE(request("DELETE", "/genres"), genreId)).status).toBe(404);
  });
});
