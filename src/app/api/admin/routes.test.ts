import { createHash, randomUUID } from "node:crypto";

import { and, eq, inArray } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getDatabase } from "@/db";
import {
  albumArtists, albums, adminSessions, appSettings, artists, inProgressTracks, jobs, listenEvents,
  lists, playbackState, posts, tracks,
} from "@/db/schema";

import { downloadImage } from "@/lib/enrichment/media-download";
import { resolveSpotifyArtistArtwork } from "@/lib/enrichment/spotify-artwork";

import { POST as publish } from "./albums/[id]/publish/route";
import { POST as artwork } from "./artists/[id]/artwork/route";
import { POST as fetchArtwork } from "./artists/[id]/fetch-artwork/route";
import { GET as dashboard } from "./dashboard/route";
import { POST as retryJobs } from "./jobs/retry/route";
import { POST as login } from "./login/route";
import { POST as logout } from "./logout/route";
import { GET as session } from "./session/route";

const { jar } = vi.hoisted(() => {
  const values = new Map<string, string>();
  return {
    jar: {
      get: vi.fn((name: string) => {
        const value = values.get(name);
        return value === undefined ? undefined : { name, value };
      }),
      set: vi.fn((name: string, value: string) => {
        if (value) values.set(name, value);
        else values.delete(name);
      }),
      clear: () => values.clear(),
    },
  };
});

vi.mock("next/headers", () => ({ cookies: async () => jar }));
vi.mock("@/lib/enrichment/media-download", () => ({ downloadImage: vi.fn() }));
vi.mock("@/lib/enrichment/spotify-artwork", () => ({ resolveSpotifyArtistArtwork: vi.fn() }));

const cookieName = "albumlog_admin_session";
const password = "test-owner-password";
const testDatabaseUrl = process.env.ALBUMLOG_TEST_DATABASE_URL;
const origin = "http://albumlog.test";
const params = (id: string) => ({ params: Promise.resolve({ id }) });

function post(path: string, body?: unknown, headers?: HeadersInit) {
  const requestHeaders = new Headers({ Origin: origin });
  if (headers) {
    for (const [k, v] of new Headers(headers).entries()) requestHeaders.set(k, v);
  }
  if (body !== undefined && !requestHeaders.has("content-type")) {
    requestHeaders.set("content-type", "application/json");
  }
  return new Request(origin + path, {
    method: "POST",
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: requestHeaders,
  });
}

beforeEach(() => {
  jar.clear();
  vi.clearAllMocks();
  vi.mocked(downloadImage).mockReset();
  vi.mocked(resolveSpotifyArtistArtwork).mockReset();
  vi.stubEnv("ADMIN_PASSWORD", password);
  vi.stubEnv("ADMIN_PASSWORD_HASH", undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("admin route access", () => {
  it("guards every admin API route except login when unauthenticated", async () => {
    const id = randomUUID();
    const responses = await Promise.all([
      session(),
      logout(post("/api/admin/logout")),
      dashboard(),
      publish(post(`/api/admin/albums/${id}/publish`), params(id)),
      artwork(post(`/api/admin/artists/${id}/artwork`, { action: "approve" }), params(id)),
      fetchArtwork(post(`/api/admin/artists/${id}/fetch-artwork`, { apply: false }), params(id)),
      retryJobs(post("/api/admin/jobs/retry")),
    ]);
    expect(responses.map((response) => response.status)).toEqual([401, 401, 401, 401, 401, 401, 401]);
    expect(responses[0].headers.get("cache-control")).toBe("no-store");
    expect(await responses[0].json()).toEqual({ error: "Authentication required." });
  });

  it("rejects missing/cross-origin headers, non-JSON login, oversized bodies, and malformed bodies", async () => {
    expect((await login(post("/api/admin/login", { password }, { Origin: "https://evil.test" }))).status).toBe(403);
    expect((await login(new Request(origin + "/api/admin/login", {
      method: "POST",
      body: JSON.stringify({ password }),
      headers: { "content-type": "application/json" },
    }))).status).toBe(403);
    expect((await login(post("/api/admin/login", { password }, { "content-type": "text/plain" }))).status).toBe(415);
    expect((await login(post("/api/admin/login", { password: "x".repeat(5000) }))).status).toBe(413);
    expect((await login(post("/api/admin/login", { password: null }))).status).toBe(400);
    expect(jar.set).not.toHaveBeenCalled();
  });

  it("responds with 429 and Retry-After after ten failures", async () => {
    vi.stubEnv("TRUST_PROXY", "true");
    const headers = { "X-Forwarded-For": "198.51.100.20" };
    for (let i = 0; i < 10; i++) {
      expect((await login(post("/api/admin/login", { password: "wrong" }, headers))).status).toBe(401);
    }
    const response = await login(post("/api/admin/login", { password }, headers));
    expect(response.status).toBe(429);
    expect(Number(response.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(jar.set).not.toHaveBeenCalled();
  });
});

// Point ALBUMLOG_TEST_DATABASE_URL at an empty, migrated test database to run against PostgreSQL.
describe.skipIf(!testDatabaseUrl)("admin routes with PostgreSQL", () => {
  let database: ReturnType<typeof getDatabase>;
  let seeded = false;
  const progressId = randomUUID();
  const pendingId = randomUUID();
  const queuedId = randomUUID();
  const reviewedId = randomUUID();
  const artistId = randomUUID();
  const lockedArtistId = randomUUID();
  const listId = randomUUID();
  const postId = randomUUID();
  const jobIds = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const oldImage = "https://i.scdn.co/image/old";
  const newImage = "https://i.scdn.co/image/new";
  const listenedBefore = new Date("2026-01-01T00:00:00.000Z");

  beforeAll(async () => {
    const previousUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = testDatabaseUrl!;
    database = getDatabase();
    if (previousUrl) process.env.DATABASE_URL = previousUrl;
    else delete process.env.DATABASE_URL;

    const { db } = database;
    await db.transaction(async (tx) => {
      await tx.insert(albums).values([
        {
          id: progressId, slug: progressId, title: "Tracking", status: "in_progress", totalTracks: 4,
          listenCount: 1, firstListenedAt: listenedBefore, lastListenedAt: listenedBefore,
        },
        {
          id: pendingId, slug: pendingId, title: "Awaiting review", status: "pending_review",
          listenCount: 2, rating: 85, lockedFields: { cover: true, title: false },
          metadataVec: Array<number>(384).fill(0.01), lastListenedAt: listenedBefore,
        },
        { id: queuedId, slug: queuedId, title: "Queued", status: "listen_to" },
        { id: reviewedId, slug: reviewedId, title: "Reviewed", status: "reviewed" },
      ]);
      await tx.insert(artists).values([
        { id: artistId, slug: artistId, name: "Main Artist", imageUrl: oldImage, imagePath: "/cached.jpg",
          pendingImageUrl: newImage, pendingImageDetectedAt: listenedBefore },
        { id: lockedArtistId, slug: lockedArtistId, name: "Guest Artist", imageUrl: oldImage,
          pendingImageUrl: newImage, lockedFields: { image: true } },
      ]);
      await tx.insert(albumArtists).values([
        { albumId: pendingId, artistId, position: 0 },
        { albumId: pendingId, artistId: lockedArtistId, position: 1 },
        { albumId: progressId, artistId, position: 0 },
      ]);
      await tx.insert(tracks).values({
        albumId: progressId, title: "Current Track", trackNumber: 2, spotifyId: "track-2",
      });
      await tx.insert(inProgressTracks).values([
        { albumId: progressId, trackSpotifyId: "track-1", playedMs: 100, durationMs: 100, completed: true },
        { albumId: progressId, trackSpotifyId: "track-2", playedMs: 50, durationMs: 100 },
      ]);
      await tx.insert(playbackState).values({
        albumId: progressId, trackSpotifyId: "track-2", isPlaying: true, lastPolledAt: new Date(),
      });
      await tx.insert(appSettings).values({ key: "spotify_polling_enabled", value: true });
      await tx.insert(lists).values({ id: listId, slug: listId, title: "List" });
      await tx.insert(posts).values({ id: postId, slug: postId, title: "Post", bodyMd: "Test" });
      await tx.insert(jobs).values([
        { id: jobIds[0], type: "embed_audio", status: "pending" },
        { id: jobIds[1], type: "embed_audio", status: "running" },
        { id: jobIds[2], type: "enrich_album", status: "failed" },
        { id: jobIds[3], type: "check_artist_artwork", status: "completed", updatedAt: listenedBefore },
      ]);
    });
    seeded = true;
  });

  beforeEach(() => {
    vi.stubEnv("DATABASE_URL", testDatabaseUrl);
  });

  afterAll(async () => {
    if (!database) return;
    const { db, pool } = database;
    try {
      if (!seeded) return;
      await db.delete(playbackState).where(eq(playbackState.albumId, progressId));
      await db.delete(appSettings).where(and(eq(appSettings.key, "spotify_polling_enabled"), eq(appSettings.value, true)));
      await db.delete(jobs).where(inArray(jobs.id, jobIds));
      await db.delete(albums).where(inArray(albums.id, [progressId, pendingId, queuedId, reviewedId]));
      await db.delete(artists).where(inArray(artists.id, [artistId, lockedArtistId]));
      await db.delete(lists).where(eq(lists.id, listId));
      await db.delete(posts).where(eq(posts.id, postId));
    } finally {
      await pool.end();
    }
  });

  async function signIn() {
    const response = await login(post("/api/admin/login", { password }, { Origin: origin }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ authenticated: true });
    const token = jar.get(cookieName)?.value;
    expect(token).toMatch(/^[a-f\d]{64}$/);
    return createHash("sha256").update(token!).digest("hex");
  }

  it("stores only a 30-day token hash, cleans up expiry, and revokes sessions on logout", async () => {
    const { db } = database;
    const expiredId = randomUUID();
    await db.insert(adminSessions).values({ id: expiredId, expiresAt: listenedBefore });
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("COOKIE_SECURE", undefined);

    const before = Date.now();
    const firstId = await signIn();
    const [stored] = await db.select().from(adminSessions).where(eq(adminSessions.id, firstId));
    const ttlMs = 30 * 24 * 60 * 60 * 1000;
    expect(stored.expiresAt.getTime()).toBeGreaterThanOrEqual(before + ttlMs);
    expect(stored.expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + ttlMs);
    expect(jar.set).toHaveBeenLastCalledWith(cookieName, expect.any(String), {
      httpOnly: true, secure: true, sameSite: "lax", path: "/", expires: stored.expiresAt,
    });
    expect(await db.$count(adminSessions, eq(adminSessions.id, expiredId))).toBe(0);
    expect(await (await session()).json()).toEqual({ authenticated: true });

    await db.update(adminSessions).set({ expiresAt: listenedBefore }).where(eq(adminSessions.id, firstId));
    expect((await session()).status).toBe(401);
    const secondId = await signIn();
    const thirdId = await signIn();
    expect(await db.$count(adminSessions, inArray(adminSessions.id, [firstId, secondId]))).toBe(0);
    expect((await logout(post("/api/admin/logout", undefined, { Origin: origin }))).status).toBe(200);
    expect(await db.$count(adminSessions, eq(adminSessions.id, thirdId))).toBe(0);
    expect(jar.get(cookieName)).toBeUndefined();
    expect((await session()).status).toBe(401);
  });

  it("returns complete, joined dashboard data and omits private worker payloads", async () => {
    await signIn();
    const newestId = randomUUID();
    const undatedId = randomUUID();
    try {
      await database.db.insert(albums).values([
        { id: newestId, slug: newestId, title: "Listened later", status: "pending_review", lastListenedAt: new Date("2026-01-02") },
        { id: undatedId, slug: undatedId, title: "Undated", status: "pending_review" },
      ]);
      const response = await dashboard();
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const data = await response.json();
      expect(data.inProgress).toEqual([expect.objectContaining({
        id: progressId, artistName: "Main Artist", totalTracks: 4, tracksPlayed: 1, completionRatio: 0.375,
      })]);
      expect(data.pendingReview).toEqual([
        expect.objectContaining({ id: newestId }),
        expect.objectContaining({
          id: pendingId, artistName: "Main Artist, Guest Artist", listenCount: 2, rating: 85,
          lockedFieldCount: 1, hasMetadataVec: true, hasAudioVecs: false,
        }),
        expect.objectContaining({ id: undatedId }),
      ]);
      expect(data.pendingArtistArtwork).toHaveLength(2);
      expect(data.jobsSummary).toMatchObject({
        enabled: true, live: true, pending: 1, running: 1, failed: 1, audioPending: 1, audioRunning: 1,
        lastArtworkCheck: listenedBefore.toISOString(),
        playback: { trackTitle: "Current Track", albumId: progressId, albumTitle: "Tracking", isPlaying: true },
      });
      expect(data.counts).toEqual({ reviewed: 1, listenTo: 1, pendingReview: 3, inProgress: 1, artists: 2, lists: 1, posts: 1 });
      expect(JSON.stringify(data)).not.toMatch(/"(payload|lockedFields|metadataVec)":/);
    } finally {
      await database.db.delete(albums).where(inArray(albums.id, [newestId, undatedId]));
      await logout(post("/api/admin/logout"));
    }
  });

  it("retries failed audio jobs only after a valid selection or a bodyless dashboard request", async () => {
    await signIn();
    vi.stubEnv("EMBEDDER_URL", undefined);
    const { db } = database;
    const ids = [randomUUID(), randomUUID(), randomUUID()];
    const [first, second, other] = ids;
    const path = "/api/admin/jobs/retry";
    await db.insert(jobs).values(ids.map((id) => ({
      id, type: id === other ? "enrich_album" as const : "embed_audio" as const,
      status: "failed" as const, attempts: 3, lastError: "Previous error.",
    })));
    try {
      const malformed = new Request(origin + path, {
        method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: "{",
      });
      expect((await retryJobs(malformed)).status).toBe(400);
      for (const body of [null, [], {}, { jobId: 1 }, { jobId: "bad-id" }, { all: false }, { jobId: first, all: true }]) {
        expect((await retryJobs(post(path, body))).status).toBe(400);
      }
      expect((await retryJobs(post(path, { jobId: "x".repeat(512 * 1024) }))).status).toBe(413);
      expect(await db.$count(jobs, and(inArray(jobs.id, ids), eq(jobs.status, "failed")))).toBe(3);

      const selected = await retryJobs(post(path, { jobId: first }));
      expect(selected.status).toBe(200);
      expect(await selected.json()).toEqual({ retried: 1 });
      const [updated] = await db.select().from(jobs).where(eq(jobs.id, first));
      expect(updated).toMatchObject({ status: "pending", attempts: 0, lastError: null });
      expect(await db.$count(jobs, and(eq(jobs.id, second), eq(jobs.status, "failed")))).toBe(1);

      const all = await retryJobs(post(path, { all: true }));
      expect(all.status).toBe(200);
      expect(await all.json()).toEqual({ retried: 1 });
      await db.update(jobs).set({ status: "failed" }).where(eq(jobs.id, first));
      const bodyless = await retryJobs(post(path));
      expect(bodyless.status).toBe(200);
      expect(await bodyless.json()).toEqual({ retried: 1 });
      await db.update(jobs).set({ status: "failed" }).where(eq(jobs.id, first));
      const init = {
        method: "POST", headers: { Origin: origin, "Content-Length": "0" },
        body: new ReadableStream({ start: (controller) => controller.close() }),
        duplex: "half",
      };
      const streamed = await retryJobs(new Request(origin + path, init));
      expect(streamed.status).toBe(200);
      expect(await streamed.json()).toEqual({ retried: 1 });
      expect(await db.$count(jobs, and(eq(jobs.id, other), eq(jobs.status, "failed")))).toBe(1);
    } finally {
      await db.delete(jobs).where(inArray(jobs.id, ids));
      await logout(post("/api/admin/logout"));
    }
  });

  it("fetches missing artwork directly and requires a current Spotify preview to replace it", async () => {
    await signIn();
    const id = randomUUID();
    const { db } = database;
    const path = `/api/admin/artists/${id}/fetch-artwork`;
    const fetch = (body: unknown) => fetchArtwork(post(path, body), params(id));
    const downloads = vi.mocked(downloadImage);
    const spotifyId = "spotifyTest";
    vi.mocked(resolveSpotifyArtistArtwork).mockResolvedValue({ imageUrl: oldImage, spotifyId });
    downloads.mockResolvedValueOnce("first.jpg");

    try {
      await db.insert(artists).values({ id, name: "New artist", slug: id, lockedFields: { image: true } });
      expect((await fetchArtwork(post(path, { apply: false }, { Origin: "https://other.test" }), params(id))).status).toBe(403);
      const initial = await fetch({ apply: false });
      expect(initial.status).toBe(200);
      expect(await initial.json()).toEqual({ artist: { imagePath: "first.jpg", imageUrl: oldImage, spotifyId } });
      expect(downloads).toHaveBeenCalledOnce();

      vi.mocked(resolveSpotifyArtistArtwork).mockResolvedValue({ imageUrl: newImage, spotifyId });
      const check = await fetch({ apply: false });
      expect(check.status).toBe(200);
      const { preview } = await check.json();
      expect(preview).toEqual({ currentUrl: "/api/media/first.jpg", candidateUrl: newImage, revision: expect.any(String) });
      expect((await fetch({ apply: true, imageUrl: newImage, revision: "stale" })).status).toBe(409);
      expect((await fetch({ apply: true, imageUrl: oldImage, revision: preview.revision })).status).toBe(409);
      expect(downloads).toHaveBeenCalledOnce();

      downloads.mockResolvedValueOnce("second.jpg");
      expect((await fetch({ apply: true, imageUrl: newImage, revision: preview.revision })).status).toBe(200);
      const [updated] = await db.select().from(artists).where(eq(artists.id, id));
      expect(updated).toMatchObject({ imagePath: "second.jpg", imageUrl: newImage, lockedFields: { image: true } });
    } finally {
      await db.delete(artists).where(eq(artists.id, id));
      await logout(post("/api/admin/logout"));
    }
  });

  it("publishes tracked and queued albums atomically and notifies only after a committed transition", async () => {
    await signIn();
    try {
      const webhook = "https://discord.com/api/webhooks/manual/secret";
      vi.stubEnv("DISCORD_WEBHOOK_URL", webhook);
      vi.stubEnv("NEXT_PUBLIC_SITE_URL", origin);
      const committed: string[] = [];
      const fetch = vi.fn(async (url: string, options?: RequestInit) => {
        if (url !== webhook) return new Response(null, { status: 500 });
        const body = JSON.parse(String(options?.body));
        const id = body.embeds[0].url.split("/").at(-1);
        const count = await database.db.$count(listenEvents, eq(listenEvents.albumId, id));
        if (count) committed.push(id);
        return new Response(null, { status: 204 });
      });
      vi.stubGlobal("fetch", fetch);
      const publishAlbum = (id: string) => publish(post(`/api/admin/albums/${id}/publish`), params(id));
      const results = await Promise.all([publishAlbum(progressId), publishAlbum(progressId)]);
      expect(results.map(({ status }) => status).sort()).toEqual([200, 409]);
      const { album } = await results.find((response) => response.ok)!.json();
      expect(album).toMatchObject({
        id: progressId, status: "pending_review", listenCount: 2,
        firstListenedAt: listenedBefore.toISOString(),
      });
      const { db } = database;
      const event = await db.select().from(listenEvents).where(eq(listenEvents.albumId, progressId));
      expect(event).toEqual([expect.objectContaining({
        source: "manual", tracksPlayed: 1, totalTracks: 4, completionRatio: 0.375,
        listenedAt: new Date(album.lastListenedAt),
      })]);
      expect(await db.$count(inProgressTracks, eq(inProgressTracks.albumId, progressId))).toBe(0);

      const first = await publishAlbum(queuedId);
      expect(first.status).toBe(200);
      const queued = (await first.json()).album;
      expect(queued.listenCount).toBe(1);
      expect(queued.firstListenedAt).toBe(queued.lastListenedAt);
      expect((await publishAlbum(reviewedId)).status).toBe(409);
      expect((await publishAlbum("not-a-uuid")).status).toBe(400);
      expect((await publishAlbum(randomUUID())).status).toBe(404);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(committed).toEqual([progressId, queuedId]);
    } finally {
      await logout(post("/api/admin/logout"));
    }
  });

  it("rejects stale artwork, respects locks, and clears pending fields on both decisions", async () => {
    await signIn();
    try {
      const decide = (id: string, body: object) => artwork(post(`/api/admin/artists/${id}/artwork`, body), params(id));
      expect((await decide(artistId, { action: "replace" })).status).toBe(400);
      expect((await decide(artistId, { action: "approve", pendingImageUrl: oldImage })).status).toBe(409);
      expect((await decide(lockedArtistId, { action: "approve" })).status).toBe(409);

      vi.mocked(downloadImage).mockResolvedValueOnce("cached-portrait.png");
      const approved = await decide(artistId, { action: "approve", pendingImageUrl: newImage });
      expect(await approved.json()).toMatchObject({ artist: { imageUrl: newImage, imagePath: "cached-portrait.png", pendingImageUrl: null } });
      const { db } = database;
      const [updated] = await db.select().from(artists).where(eq(artists.id, artistId));
      expect(updated).toMatchObject({ imagePath: "cached-portrait.png", pendingImageDetectedAt: null });
      expect((await decide(artistId, { action: "approve" })).status).toBe(409);

      const rejected = await decide(lockedArtistId, { action: "reject" });
      expect(await rejected.json()).toMatchObject({ artist: { imageUrl: oldImage, pendingImageUrl: null } });
      await db.update(artists).set({ pendingImageUrl: newImage }).where(eq(artists.id, lockedArtistId));
      vi.mocked(downloadImage).mockRejectedValueOnce(new Error("Offline"));
      const failed = await decide(lockedArtistId, { action: "approve", force: true });
      expect(failed.status).toBe(502);
      const [stillPending] = await db.select().from(artists).where(eq(artists.id, lockedArtistId));
      expect(stillPending).toMatchObject({ imageUrl: oldImage, pendingImageUrl: newImage });

      vi.mocked(downloadImage).mockResolvedValueOnce("retried-portrait.png");
      const forced = await decide(lockedArtistId, { action: "approve", force: true });
      expect(await forced.json()).toMatchObject({ artist: {
        imageUrl: newImage, imagePath: "retried-portrait.png", pendingImageUrl: null,
      } });
      expect((await decide("not-a-uuid", { action: "reject" })).status).toBe(400);
      expect((await decide(randomUUID(), { action: "reject" })).status).toBe(404);
    } finally {
      await logout(post("/api/admin/logout"));
    }
  });
});
