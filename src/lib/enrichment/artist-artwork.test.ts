import { randomUUID } from "node:crypto";

import { and, eq, gte, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { getDatabase } from "@/db";
import { albumArtists, albums, appSettings, artists, jobs } from "@/db/schema";
import { saveArtist } from "@/lib/admin-cms";
import { SpotifyClient, SpotifyError } from "@/lib/spotify";

import {
  backfillMissingArtistArtwork, backfillMissingArtistSpotifyIds, checkArtistArtworkUpdates, runDailyArtistArtworkCheck,
} from "./artist-artwork";
import { fetchSpotifyArtistImage, findSpotifyArtistArtwork, resolveSpotifyArtistArtwork } from "./spotify-artwork";

afterEach(() => {
  vi.restoreAllMocks();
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

it("uses search when an album has no matching Spotify credits", async () => {
  const artist = { name: " Guest ", spotifyId: null };
  const spotify = {
    getAlbum: vi.fn(async () => ({
      id: "album", name: "Album", album_type: "album" as const, artists: [{ id: "headliner", name: "Headliner" }],
      images: [], total_tracks: 0, tracks: [],
    })),
    getArtist: vi.fn(async () => ({ images: [{ url: original }] })),
    searchArtists: vi.fn(async () => [{ id: "guest", name: "Guest", images: [{ url: replacement }] }]),
  };
  expect(await resolveSpotifyArtistArtwork(artist, spotify, ["album"])).toEqual({ spotifyId: "guest", imageUrl: replacement });
  expect(spotify.getArtist).not.toHaveBeenCalled();
  expect(spotify.searchArtists).toHaveBeenCalledExactlyOnceWith("Guest");
});

it("leaves same-name album credits unresolved even when Spotify search returns one artist", async () => {
  const spotify = {
    getAlbum: vi.fn(async () => ({
      id: "album", name: "Album", album_type: "album" as const,
      artists: [{ id: "headliner", name: "Shared Name" }, { id: "guest", name: "SHARED NAME" }],
      images: [], total_tracks: 0, tracks: [],
    })),
    getArtist: vi.fn(async () => ({ images: [{ url: original }] })),
    searchArtists: vi.fn(async () => [{ id: "headliner", name: "Shared Name", images: [{ url: original }] }]),
  };
  expect(await resolveSpotifyArtistArtwork({ name: "Shared Name", spotifyId: null }, spotify, ["album", "other"]))
    .toEqual({ spotifyId: null, imageUrl: null });
  expect(spotify.getAlbum).toHaveBeenCalledExactlyOnceWith("album");
  expect(spotify.getArtist).not.toHaveBeenCalled();
  expect(spotify.searchArtists).not.toHaveBeenCalled();
});

const testDatabaseUrl = process.env.ALBUMLOG_TEST_ARTWORK_DATABASE_URL ?? process.env.ALBUMLOG_TEST_ENRICHMENT_DATABASE_URL;
const cursorKey = "artist_artwork_scan_cursor";
const scheduledCheck = and(eq(jobs.type, "check_artist_artwork"), sql`${jobs.payload}->'scheduled' = 'true'::jsonb`);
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
      await db.delete(appSettings).where(eq(appSettings.key, cursorKey));
    } finally {
      await pool.end();
      vi.unstubAllEnvs();
    }
  });

  describe("artist backfill", () => {
    const albumIds: string[] = [];
    const imagePath = "/media/artist.webp";
    const requestDelayMs = 0;

    async function linkReviewedAlbum(artistId: string) {
      const { db } = connection();
      const slug = randomUUID();
      const [album] = await db.insert(albums).values({
        slug, title: slug, status: "reviewed", spotifyId: slug.replaceAll("-", ""),
      }).returning();
      albumIds.push(album.id);
      await db.insert(albumArtists).values({ albumId: album.id, artistId, position: 0 });
      return album;
    }

    function spotifyAlbum(id: string, credits: { id: string; name: string }[]) {
      return { id, name: id, album_type: "album" as const, artists: credits, images: [], total_tracks: 0, tracks: [] };
    }

    afterEach(async () => {
      const { db } = connection();
      await db.delete(albums).where(inArray(albums.id, albumIds.splice(0)));
      const ids = artistIds.splice(0);
      await db.delete(artists).where(inArray(artists.id, ids));
      await db.delete(appSettings).where(inArray(appSettings.key,
        ids.flatMap((id) => ["artist_artwork_miss:" + id, "artist_spid_miss:" + id, "spotify_artwork:" + id])));
    });

    it("fills missing artwork from a linked album and skips artists with images or locks", async () => {
      const { db } = connection();
      const missing = await seedArtist({ spotifyId: null, imageUrl: null, pendingImageUrl: original });
      const album = await linkReviewedAlbum(missing.id);
      await Promise.all([
        seedArtist(),
        seedArtist({ imageUrl: null, imagePath }),
        seedArtist({ imageUrl: null, lockedFields: { image: true } }),
      ]);
      const getAlbum = vi.fn(async (id: string) => spotifyAlbum(id, [{ id: "resolvedArtist", name: missing.name }]));
      const getArtist = vi.fn(async () => ({ images: [{ url: replacement }] }));
      const searchArtists = vi.fn(async () => []);
      const resolveArtwork: typeof resolveSpotifyArtistArtwork = (artist, _spotify, linkedIds) =>
        resolveSpotifyArtistArtwork(artist, { getAlbum, getArtist, searchArtists }, linkedIds);
      const storeRemoteImage = vi.fn(async () => imagePath);
      await backfillMissingArtistArtwork(db, { requestDelayMs, resolveArtwork, storeRemoteImage });

      expect(getAlbum).toHaveBeenCalledExactlyOnceWith(album.spotifyId);
      expect(getArtist).toHaveBeenCalledExactlyOnceWith("resolvedArtist");
      expect(searchArtists).not.toHaveBeenCalled();
      expect(storeRemoteImage).toHaveBeenCalledExactlyOnceWith(replacement);
      const [saved] = await db.select().from(artists).where(eq(artists.id, missing.id));
      expect(saved).toMatchObject({
        imagePath, imageUrl: replacement, spotifyId: "resolvedArtist", pendingImageUrl: null, pendingImageDetectedAt: null,
      });
    });

    it("discards album-derived artwork when the source album loses its Spotify ID", async () => {
      const { db } = connection();
      const artist = await seedArtist({ spotifyId: null, imageUrl: null });
      const album = await linkReviewedAlbum(artist.id);
      const resolveArtwork = async () => ({
        imageUrl: replacement, spotifyId: "resolvedArtist", albumSpotifyId: album.spotifyId!,
      });
      const storeRemoteImage = async () => {
        await db.update(albums).set({ spotifyId: null }).where(eq(albums.id, album.id));
        return imagePath;
      };
      await backfillMissingArtistArtwork(db, { requestDelayMs, resolveArtwork, storeRemoteImage });

      const [saved] = await db.select().from(artists).where(eq(artists.id, artist.id));
      expect(saved).toMatchObject({ imageUrl: null, imagePath: null, spotifyId: null });
    });

    it("records misses, skips them during cooldown and retries them after expiry", async () => {
      const { db } = connection();
      const missing = await seedArtist({ imageUrl: null });
      const key = "artist_artwork_miss:" + missing.id;
      const resolveArtwork = vi.fn(async () => ({ imageUrl: null, spotifyId: null }));
      const storeRemoteImage = vi.fn(async () => imagePath);
      const options = { requestDelayMs, resolveArtwork, storeRemoteImage };

      await backfillMissingArtistArtwork(db, options);
      const [miss] = await db.select().from(appSettings).where(eq(appSettings.key, key));
      expect(miss?.updatedAt).toBeInstanceOf(Date);
      await backfillMissingArtistArtwork(db, options);
      expect(resolveArtwork).toHaveBeenCalledTimes(1);
      expect(storeRemoteImage).not.toHaveBeenCalled();

      await db.update(appSettings).set({ updatedAt: sql`now() - interval '15 days'` }).where(eq(appSettings.key, key));
      await backfillMissingArtistArtwork(db, { ...options, resolveArtwork: async () => ({
        imageUrl: replacement, spotifyId: null,
      }) });
      expect(storeRemoteImage).toHaveBeenCalledExactlyOnceWith(replacement);
      expect(await db.select().from(appSettings).where(eq(appSettings.key, key))).toEqual([]);
    });

    it("caps the batch and prioritizes artists with reviewed albums", async () => {
      const { db } = connection();
      await seedArtist({ imageUrl: null });
      const reviewed = await seedArtist({ imageUrl: null });
      await linkReviewedAlbum(reviewed.id);
      const resolveArtwork = vi.fn(async () => ({ imageUrl: null, spotifyId: null }));
      await backfillMissingArtistArtwork(db, { batchSize: 1, requestDelayMs, resolveArtwork });
      expect(resolveArtwork).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: reviewed.id }), undefined, []);
    });

    it.each(["lookup", "download"])("cools down a broken %s through the next daily batch", async (failure) => {
      const { db } = connection();
      const broken = await seedArtist({ imageUrl: null });
      await linkReviewedAlbum(broken.id);
      const key = "artist_artwork_miss:" + broken.id;
      const resolveArtwork: typeof resolveSpotifyArtistArtwork = vi.fn(async (artist) => {
        if (artist.name === broken.name && failure === "lookup") throw new Error("Spotify unavailable");
        return { imageUrl: artist.name === broken.name ? original : replacement, spotifyId: artist.spotifyId };
      });
      const storeRemoteImage = vi.fn(async (url: string) => {
        if (url === original) throw new Error("Broken image");
        return imagePath;
      });
      const options = { batchSize: 1, requestDelayMs, resolveArtwork, storeRemoteImage };
      await backfillMissingArtistArtwork(db, options);
      const [miss] = await db.select().from(appSettings).where(eq(appSettings.key, key));
      expect(miss?.value).toEqual({ failed: true });

      const healthy = await seedArtist({ imageUrl: null });
      await db.update(appSettings).set({ updatedAt: sql`now() - interval '25 hours'` }).where(eq(appSettings.key, key));
      await backfillMissingArtistArtwork(db, options);
      expect(resolveArtwork).toHaveBeenLastCalledWith(expect.objectContaining({ id: healthy.id }), undefined, []);
      const [saved] = await db.select().from(artists).where(eq(artists.id, healthy.id));
      expect(saved.imagePath).toBe(imagePath);

      await db.update(appSettings).set({ updatedAt: sql`now() - interval '49 hours'` }).where(eq(appSettings.key, key));
      await backfillMissingArtistArtwork(db, options);
      expect(resolveArtwork).toHaveBeenLastCalledWith(expect.objectContaining({ id: broken.id }), undefined, []);
    });

    it("does not republish a dismissed Spotify image for an artist with no current artwork", async () => {
      const { db } = connection();
      const artist = await seedArtist({ imageUrl: null });
      await db.insert(appSettings).values({
        key: "spotify_artwork:" + artist.id, value: { spotifyId: artist.spotifyId, url: replacement },
      });
      const resolveArtwork = vi.fn(async () => ({ imageUrl: replacement, spotifyId: artist.spotifyId }));
      const storeRemoteImage = vi.fn(async () => imagePath);
      const options = { requestDelayMs, resolveArtwork, storeRemoteImage };
      await backfillMissingArtistArtwork(db, options);
      expect(storeRemoteImage).not.toHaveBeenCalled();
      const [missing] = await db.select().from(artists).where(eq(artists.id, artist.id));
      expect(missing.imageUrl).toBeNull();

      await db.update(appSettings).set({ updatedAt: sql`now() - interval '15 days'` })
        .where(eq(appSettings.key, "artist_artwork_miss:" + artist.id));
      resolveArtwork.mockResolvedValueOnce({ imageUrl: next, spotifyId: artist.spotifyId });
      await backfillMissingArtistArtwork(db, options);
      expect(storeRemoteImage).toHaveBeenCalledExactlyOnceWith(next);
    });

    it("honors Retry-After and stops the batch if the retry fails", async () => {
      const { db } = connection();
      await seedArtist({ imageUrl: null });
      const limited = await seedArtist({ imageUrl: null });
      await linkReviewedAlbum(limited.id);
      let retryAt = 0;
      let retriedAt = 0;
      const resolveArtwork = vi.fn(async () => {
        if (retryAt) {
          retriedAt = Date.now();
          throw new SpotifyError("Still limited.", 429, retryAt);
        }
        retryAt = Date.now() + 20;
        throw new SpotifyError("Try later.", 429, retryAt);
      });
      await expect(backfillMissingArtistArtwork(db, { requestDelayMs, resolveArtwork })).rejects.toMatchObject({ status: 429 });
      expect(retriedAt).toBeGreaterThanOrEqual(retryAt);
      expect(resolveArtwork.mock.calls).toHaveLength(2);
      for (const call of [1, 2]) {
        expect(resolveArtwork).toHaveBeenNthCalledWith(call, expect.objectContaining({ id: limited.id }), undefined, []);
      }
      expect(await db.select().from(appSettings).where(eq(appSettings.key, "artist_artwork_miss:" + limited.id))).toEqual([]);
    });

    it.each(["artwork", "Spotify ID"])("retries the daily check if the %s backfill is rate-limited", async (stage) => {
      const { db } = connection();
      const artist = await seedArtist(stage === "artwork" ? { imageUrl: null } : { spotifyId: null });
      const album = stage === "Spotify ID" ? await linkReviewedAlbum(artist.id) : null;
      const retryAt = Date.now() + 60_000;
      const rateLimit = new SpotifyError("Try later.", 429, retryAt);
      vi.stubEnv("SPOTIFY_ACCESS_TOKEN", "test");
      const lookup = album
        ? vi.spyOn(SpotifyClient.prototype, "getAlbum").mockRejectedValueOnce(rateLimit)
          .mockResolvedValue(spotifyAlbum(album.spotifyId!, [{ id: "newSpotifyId", name: artist.name }]))
        : vi.spyOn(SpotifyClient.prototype, "getArtist").mockRejectedValueOnce(rateLimit).mockResolvedValue({ images: [] });
      const checkJobs = and(scheduledCheck, gte(jobs.createdAt, new Date()));
      try {
        await checkArtistArtworkUpdates(db, async () => null);
        await expect(runDailyArtistArtworkCheck(db)).rejects.toBe(rateLimit);
        const [failed] = await db.select().from(jobs).where(checkJobs);
        expect(failed).toMatchObject({ status: "failed", runAfter: new Date(retryAt) });
        expect(await db.select().from(appSettings).where(eq(appSettings.key, cursorKey))).toMatchObject([{
          value: { stage: stage === "artwork" ? "artwork" : "spotifyId", artistId: artist.id },
        }]);
        expect(await runDailyArtistArtworkCheck(db)).toBeUndefined();
        expect(lookup).toHaveBeenCalledTimes(1);

        await db.update(jobs).set({ runAfter: sql`now() - interval '1 second'` }).where(eq(jobs.id, failed.id));
        expect(await runDailyArtistArtworkCheck(db)).toMatchObject({ failed: 0 });
        expect(lookup).toHaveBeenCalledTimes(2);
        expect(await db.$count(jobs, and(checkJobs, eq(jobs.status, "completed")))).toBe(1);
        expect(await db.$count(appSettings, eq(appSettings.key, cursorKey))).toBe(0);
      } finally {
        await db.delete(jobs).where(checkJobs);
        await db.delete(appSettings).where(eq(appSettings.key, cursorKey));
      }
    });

    it("fills a missing Spotify ID on an artist with an existing picture using matching album credits", async () => {
      const { db } = connection();
      const unlinked = await seedArtist({ spotifyId: null });
      const artist = await seedArtist({ name: " Café ", spotifyId: null });
      const album = await linkReviewedAlbum(artist.id);
      const getAlbum = vi.fn(async (id: string) => spotifyAlbum(id, [
        { id: "anotherArtist", name: "Another artist" },
        { id: "resolvedArtist", name: "CAFE\u0301" },
      ]));
      await backfillMissingArtistSpotifyIds(db, { requestDelayMs, spotify: { getAlbum } });

      expect(getAlbum).toHaveBeenCalledExactlyOnceWith(album.spotifyId);
      const [saved] = await db.select().from(artists).where(eq(artists.id, artist.id));
      expect(saved).toMatchObject({ spotifyId: "resolvedArtist", imageUrl: original });
      const [skipped] = await db.select().from(artists).where(eq(artists.id, unlinked.id));
      expect(skipped.spotifyId).toBeNull();
    });

    it.each(["unlink", "change Spotify ID"])("rechecks the source album after a concurrent %s", async (edit) => {
      const { db } = connection();
      const artist = await seedArtist({ spotifyId: null });
      const album = await linkReviewedAlbum(artist.id);
      const getAlbum = vi.fn(async (id: string) => {
        if (edit === "unlink") await db.delete(albumArtists).where(eq(albumArtists.albumId, album.id));
        else await db.update(albums).set({ spotifyId: "differentAlbum" }).where(eq(albums.id, album.id));
        return spotifyAlbum(id, [{ id: "resolvedArtist", name: artist.name }]);
      });
      await backfillMissingArtistSpotifyIds(db, { requestDelayMs, spotify: { getAlbum } });

      expect(getAlbum).toHaveBeenCalledExactlyOnceWith(album.spotifyId);
      const [saved] = await db.select().from(artists).where(eq(artists.id, artist.id));
      expect(saved.spotifyId).toBeNull();
    });

    it("cools down Spotify ID misses and duplicate IDs while saving other artists", async () => {
      const { db } = connection();
      const owner = await seedArtist({ spotifyId: "ownedId" });
      const duplicate = await seedArtist({ spotifyId: null });
      const unmatched = await seedArtist({ spotifyId: null });
      const matched = await seedArtist({ spotifyId: null });
      const [duplicateAlbum, unmatchedAlbum] = await Promise.all([
        linkReviewedAlbum(duplicate.id), linkReviewedAlbum(unmatched.id), linkReviewedAlbum(matched.id),
      ]);
      const getAlbum = vi.fn(async (id: string) => spotifyAlbum(id, id === duplicateAlbum.spotifyId
        ? [{ id: "ownedId", name: duplicate.name }]
        : id === unmatchedAlbum.spotifyId
          ? [{ id: "other1", name: "Other 1" }, { id: "other2", name: "Other 2" }]
          : [{ id: "newId", name: matched.name }]));
      const options = { requestDelayMs, spotify: { getAlbum } };
      await backfillMissingArtistSpotifyIds(db, options);
      const rows = await db.select().from(artists).where(inArray(artists.id, [owner.id, duplicate.id, unmatched.id, matched.id]));
      expect(new Map(rows.map((row) => [row.id, row.spotifyId]))).toEqual(new Map([
        [owner.id, "ownedId"], [duplicate.id, null], [unmatched.id, null], [matched.id, "newId"],
      ]));
      const keys = [duplicate.id, unmatched.id].map((id) => "artist_spid_miss:" + id);
      const misses = await db.select().from(appSettings).where(inArray(appSettings.key, keys));
      expect(misses.map(({ key }) => key).sort()).toEqual(keys.sort());
      await backfillMissingArtistSpotifyIds(db, options);
      expect(getAlbum).toHaveBeenCalledTimes(3);
    });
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
    expect(first).toEqual({ checked: 3, queued: 1, autoApproved: 0, skippedLocked: 1, failed: 0 });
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
    expect(second).toEqual({ checked: 1, queued: 0, autoApproved: 0, skippedLocked: 0, failed: 0 });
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
      .where(and(scheduledCheck, gte(jobs.createdAt, startedAt)));

    const fetch = vi.fn(async () => null);
    const results = await Promise.all([runDailyArtistArtworkCheck(db, fetch), runDailyArtistArtworkCheck(db, fetch)]);
    expect(results.filter(Boolean)).toEqual([expect.objectContaining({ checked: expect.any(Number) })]);
    expect(fetch).toHaveBeenCalled();
    fetch.mockClear();
    expect(await runDailyArtistArtworkCheck(db, fetch)).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("resumes a rate-limited scheduled scan at the same artist even after a manual check", async () => {
    const { db } = connection();
    const checkJobs = and(scheduledCheck, gte(jobs.createdAt, startedAt));
    await db.update(jobs).set({ updatedAt: sql`now() - interval '25 hours'` }).where(checkJobs);
    const catalog = [await seedArtist(), await seedArtist(), await seedArtist()].sort((a, b) => a.id.localeCompare(b.id));
    const [first, limited, last] = catalog;
    const retryAt = Date.now() + 60_000;
    const rateLimit = new SpotifyError("Try later.", 429, retryAt);
    let limitedOnce = false;
    const fetch = vi.fn(async (id: string) => {
      if (id === limited.spotifyId && !limitedOnce) {
        limitedOnce = true;
        throw rateLimit;
      }
      return original;
    });
    const queried = () => fetch.mock.calls.map(([id]) => id).filter((id) => catalog.some(({ spotifyId }) => id === spotifyId));
    await expect(runDailyArtistArtworkCheck(db, fetch)).rejects.toBe(rateLimit);
    expect(queried()).toEqual([first.spotifyId, limited.spotifyId]);
    expect(await db.select().from(appSettings).where(eq(appSettings.key, cursorKey))).toMatchObject([{
      value: { stage: "scan", artistId: limited.id },
    }]);

    fetch.mockClear();
    await checkArtistArtworkUpdates(db, async () => original);
    expect(await runDailyArtistArtworkCheck(db, fetch)).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
    await db.update(jobs).set({ runAfter: sql`now() - interval '1 second'` })
      .where(and(checkJobs, eq(jobs.status, "failed")));
    await runDailyArtistArtworkCheck(db, fetch);
    expect(queried()).toEqual([limited.spotifyId, last.spotifyId]);
    expect(await db.$count(appSettings, eq(appSettings.key, cursorKey))).toBe(0);
  });
});
