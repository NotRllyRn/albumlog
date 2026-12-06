import { randomUUID } from "node:crypto";

import { and, eq, gte, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { getDatabase } from "@/db";
import { appSettings, artists, jobs } from "@/db/schema";
import { saveArtist } from "@/lib/admin-cms";
import { SpotifyClient, SpotifyError } from "@/lib/spotify";

import { checkArtistArtworkUpdates, runDailyArtistArtworkCheck } from "./artist-artwork";
import { fetchSpotifyArtistImage, findSpotifyArtistArtwork } from "./spotify-artwork";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const original = "https://i.scdn.co/image/original";
const replacement = "https://i.scdn.co/image/replacement";
const next = "https://i.scdn.co/image/next";

it("fetches Spotify artist images using the client credentials grant", async () => {
  vi.stubEnv("SPOTIFY_CLIENT_ID", "test-client");
  vi.stubEnv("SPOTIFY_CLIENT_SECRET", "test-secret");
  const fetch = vi.fn(async (input: Request | URL | string, options?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const headers = new Headers(options?.headers);
    if (url.hostname === "accounts.spotify.com") {
      expect(options?.method).toBe("POST");
      expect(headers.get("authorization")).toBe("Basic " + Buffer.from("test-client:test-secret").toString("base64"));
      expect(String(options?.body)).toBe("grant_type=client_credentials");
      return Response.json({ access_token: "spotify-test-token", expires_in: 3600 });
    }
    expect(url.href).toBe("https://api.spotify.com/v1/artists/exampleArtist");
    expect(headers.get("authorization")).toBe("Bearer spotify-test-token");
    return Response.json({ images: [{ url: original, width: 64 }, { url: replacement, width: 640 }] });
  });
  const spotify = new SpotifyClient({ read: async () => null, write: async () => {} }, fetch);
  expect(await fetchSpotifyArtistImage("exampleArtist", spotify)).toBe(replacement);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("selects an exact Spotify artist from search and rejects ambiguous names", async () => {
  const fetch = vi.fn(async (input: Request | URL | string) => {
    const url = new URL(input instanceof Request ? input.url : input);
    expect(url.pathname).toBe("/v1/search");
    expect(Object.fromEntries(url.searchParams)).toEqual({ q: "A & B", type: "artist", limit: "10" });
    return Response.json({ artists: { items: [
      { id: "near", name: "A B", images: [{ url: original }] },
      { id: "exact", name: "a & b", images: [{ url: replacement }] },
    ] } });
  });
  const spotify = new SpotifyClient({
    read: async () => ({ accessToken: "test", refreshToken: "", scope: "", expiresAt: Date.now() + 60_000 }),
    write: async () => {},
  }, fetch);
  const artist = { name: " A & B ", spotifyId: null };
  expect(await findSpotifyArtistArtwork(artist, spotify)).toBe(replacement);

  fetch.mockResolvedValueOnce(Response.json({ artists: { items: [
    { id: "first", name: "A & B" }, { id: "second", name: "A & B" },
  ] } }));
  await expect(findSpotifyArtistArtwork(artist, spotify)).rejects.toMatchObject({ status: 409 });
});

const testDatabaseUrl = process.env.ALBUMLOG_TEST_ENRICHMENT_DATABASE_URL;
describe.skipIf(!testDatabaseUrl)("artwork review with PostgreSQL", () => {
  const startedAt = new Date();
  const artistIds: string[] = [];

  function connection() {
    vi.stubEnv("DATABASE_URL", testDatabaseUrl);
    return getDatabase();
  }

  async function seedArtist(fields: Partial<typeof artists.$inferInsert> = {}) {
    const { db } = connection();
    const slug = randomUUID();
    const [artist] = await db.insert(artists).values({
      slug, name: slug, imageUrl: original, spotifyId: slug.replaceAll("-", ""), ...fields,
    }).returning();
    artistIds.push(artist.id);
    return artist;
  }

  afterAll(async () => {
    const { db, pool } = connection();
    try {
      if (artistIds.length) {
        await db.delete(artists).where(inArray(artists.id, artistIds));
        await db.delete(appSettings).where(inArray(appSettings.key, artistIds.map((id) => "spotify_artwork:" + id)));
      }
      await db.delete(jobs).where(and(eq(jobs.type, "check_artist_artwork"), gte(jobs.createdAt, startedAt)));
    } finally {
      await pool.end();
      vi.unstubAllEnvs();
    }
  });

  it("queues changed images once and skips locked, missing, and unchanged images", async () => {
    const { db } = connection();
    const [changed, unchanged, locked, noImage] = await Promise.all([
      seedArtist(), seedArtist(), seedArtist({ lockedFields: { image: true } }), seedArtist({ imageUrl: null }),
      seedArtist({ spotifyId: null }),
    ]);
    const fetch = vi.fn(async (spotifyId: string) => spotifyId === changed.spotifyId ? replacement :
      spotifyId === unchanged.spotifyId ? original : null);
    const first = await checkArtistArtworkUpdates(db, fetch);
    expect(first).toEqual({ checked: 3, queued: 1, skippedLocked: 1, failed: 0 });
    expect(fetch).not.toHaveBeenCalledWith(locked.spotifyId);

    const [artist] = await db.select().from(artists).where(eq(artists.id, changed.id));
    expect(artist).toMatchObject({ imageUrl: original, pendingImageUrl: replacement, pendingImageDetectedAt: expect.any(Date) });
    for (const id of [unchanged.id, locked.id, noImage.id]) {
      const [row] = await db.select().from(artists).where(eq(artists.id, id));
      expect(row.pendingImageUrl).toBeNull();
    }
    const completed = await db.select().from(jobs).where(and(eq(jobs.type, "check_artist_artwork"), eq(jobs.status, "completed")));
    expect(completed).toEqual(expect.arrayContaining([expect.objectContaining({ payload: first, updatedAt: expect.any(Date) })]));

    const second = await checkArtistArtworkUpdates(db, fetch, { artistId: changed.id });
    expect(second).toEqual({ checked: 1, queued: 0, skippedLocked: 0, failed: 0 });
    const [same] = await db.select().from(artists).where(eq(artists.id, changed.id));
    expect(same.pendingImageDetectedAt).toEqual(artist.pendingImageDetectedAt);
  });

  it("keeps a rejected image dismissed until Spotify publishes a different image", async () => {
    const { db } = connection();
    const artist = await seedArtist();
    const options = { artistId: artist.id };
    expect((await checkArtistArtworkUpdates(db, async () => replacement, options)).queued).toBe(1);
    await db.update(artists).set({ pendingImageUrl: null, pendingImageDetectedAt: null }).where(eq(artists.id, artist.id));
    expect((await checkArtistArtworkUpdates(db, async () => replacement, options)).queued).toBe(0);
    expect((await checkArtistArtworkUpdates(db, async () => next, options)).queued).toBe(1);
    const [row] = await db.select().from(artists).where(eq(artists.id, artist.id));
    expect(row).toMatchObject({ imageUrl: original, pendingImageUrl: next });
  });

  it("checks the lock again before saving a fetched image", async () => {
    const { db } = connection();
    const artist = await seedArtist();
    const result = await checkArtistArtworkUpdates(db, async () => {
      await db.update(artists).set({ lockedFields: { image: true } }).where(eq(artists.id, artist.id));
      return replacement;
    }, { artistId: artist.id });
    expect(result.queued).toBe(0);
    const [row] = await db.select().from(artists).where(eq(artists.id, artist.id));
    expect(row.pendingImageUrl).toBeNull();
  });

  it("honors Retry-After and continues after another artist request fails", async () => {
    const { db } = connection();
    const rows = await Promise.all([seedArtist(), seedArtist(), seedArtist()]);
    const [limited, failing, healthy] = rows.sort((left, right) => left.id.localeCompare(right.id));
    let retryAt = 0;
    const queried: string[] = [];
    const fetch = async (spotifyId: string) => {
      if (!rows.some((row) => row.spotifyId === spotifyId)) return null;
      queried.push(spotifyId);
      if (spotifyId === limited.spotifyId && !retryAt) {
        retryAt = Date.now() + 20;
        throw new SpotifyError("Try later.", 429, retryAt);
      }
      expect(Date.now()).toBeGreaterThanOrEqual(retryAt);
      if (spotifyId === failing.spotifyId) throw new Error("Offline");
      return replacement;
    };
    expect(await checkArtistArtworkUpdates(db, fetch)).toMatchObject({ queued: 2, failed: 1 });
    expect(queried).toEqual([limited.spotifyId, limited.spotifyId, failing.spotifyId, healthy.spotifyId]);
    const [saved] = await db.select().from(artists).where(eq(artists.id, healthy.id));
    expect(saved.pendingImageUrl).toBe(replacement);
  });

  it("clears a pending portrait when the Spotify ID changes", async () => {
    const artist = await seedArtist({ pendingImageUrl: replacement, pendingImageDetectedAt: new Date() });
    expect(await saveArtist({ name: "New name" }, artist.id)).toMatchObject({ pendingImageUrl: replacement });
    expect(await saveArtist({ spotifyId: "new-artist-id" }, artist.id)).toMatchObject({
      spotifyId: "new-artist-id", pendingImageUrl: null, pendingImageDetectedAt: null,
    });
  });

  it("runs one all-artist scan per day even with concurrent scheduler calls", async () => {
    const { db } = connection();
    await db.update(jobs).set({ updatedAt: new Date(Date.now() - 25 * 60 * 60 * 1_000) })
      .where(and(eq(jobs.type, "check_artist_artwork"), sql`not (${jobs.payload} ? 'artistId')`, gte(jobs.createdAt, startedAt)));

    const fetch = vi.fn(async () => null);
    const results = await Promise.all([runDailyArtistArtworkCheck(db, fetch), runDailyArtistArtworkCheck(db, fetch)]);
    expect(results.filter(Boolean)).toEqual([expect.objectContaining({ checked: expect.any(Number) })]);
    expect(fetch).toHaveBeenCalled();
    fetch.mockClear();
    expect(await runDailyArtistArtworkCheck(db, fetch)).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });
});
