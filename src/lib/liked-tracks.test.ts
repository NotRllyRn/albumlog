import { eq, sql } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getDatabase } from "@/db";
import { albumArtists, albums, appSettings, artists, tracks } from "@/db/schema";
import { syncLikedTracks } from "@/lib/liked-tracks";
import { SpotifyError, type SpotifyClient, type SpotifySavedTracksPage } from "@/lib/spotify";

const dbUrl = process.env.ALBUMLOG_TEST_LIKED_TRACKS_DATABASE_URL;
const stateKey = "spotify_liked_tracks_sync";
const older = "2026-12-01T00:00:00Z";
const newer = "2026-12-02T00:00:00Z";

function saved(id: string, addedAt = older) {
  return { added_at: addedAt, track: { id, name: id, artists: [{ id: "spotify-artist", name: "Artist" }] } };
}

function page(items: SpotifySavedTracksPage["items"], offset = 0, total = items.length): SpotifySavedTracksPage {
  return { items, offset, total, next: offset + items.length < total ? "next" : null };
}

// Use a dedicated migrated database for this suite.
describe.skipIf(!dbUrl)("Spotify liked track sync", () => {
  let database: ReturnType<typeof getDatabase>;
  let albumId: string;
  const spotify = { getSavedTracks: vi.fn<SpotifyClient["getSavedTracks"]>() };

  beforeEach(async () => {
    vi.stubEnv("DATABASE_URL", dbUrl);
    database = getDatabase();
    const { db } = database;
    spotify.getSavedTracks.mockReset();
    await db.delete(appSettings).where(eq(appSettings.key, stateKey));
    await db.delete(albums).where(eq(albums.slug, "liked-tracks"));
    await db.delete(artists).where(eq(artists.slug, "liked-tracks-artist"));
    const [album] = await db.insert(albums).values({ slug: "liked-tracks", title: "Album" }).returning();
    const [artist] = await db.insert(artists).values({ slug: "liked-tracks-artist", name: "Artist" }).returning();
    albumId = album.id;
    await db.insert(albumArtists).values({ albumId, artistId: artist.id, position: 0 });
    await db.insert(tracks).values([
      { albumId, trackNumber: 1, title: "First", spotifyId: "first" },
      { albumId, trackNumber: 2, title: "Second Song", spotifyId: "album-version" },
      { albumId, trackNumber: 3, title: "Third", spotifyId: "third" },
    ]);
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await database.pool.end();
  });

  function run() {
    return syncLikedTracks(database.db, spotify, { requestDelayMs: 0 });
  }

  async function likedIds() {
    const rows = await database.db.select({ spotifyId: tracks.spotifyId }).from(tracks)
      .where(eq(tracks.spotifyLiked, true)).orderBy(tracks.trackNumber);
    return rows.map((track) => track.spotifyId);
  }

  it("paginates an initial full sync and matches relinked IDs and same-artist titles", async () => {
    const filler = Array.from({ length: 49 }, (_, i) => saved(`other-${i}`));
    const first = saved("relinked");
    const single = saved("single-version");
    const firstPage = page([{ ...first, track: { ...first.track, linked_from: { id: "first" } } }, ...filler], 0, 52);
    spotify.getSavedTracks
      .mockResolvedValueOnce(firstPage)
      .mockResolvedValueOnce(page([
        { ...single, track: { ...single.track, name: "  SECOND   song " } },
        { ...saved("different-third"), track: { id: "different-third", name: "Third", artists: [{ id: "other", name: "Other" }] } },
      ], 50, 52))
      .mockResolvedValueOnce(firstPage);

    await expect(run()).resolves.toMatchObject({ full: true, updated: 2, total: 52 });
    expect(spotify.getSavedTracks.mock.calls).toEqual([[50, 0], [50, 50], [50, 0]]);
    expect(await likedIds()).toEqual(["first", "album-version"]);
  });

  it("matches same-name titles only when known artist IDs agree", async () => {
    await database.db.update(artists).set({ spotifyId: "spotify-artist" }).where(eq(artists.slug, "liked-tracks-artist"));
    spotify.getSavedTracks.mockResolvedValueOnce(page([
      { added_at: older, track: { id: "other-artist-track", name: "First", artists: [{ id: "homonym", name: "Artist" }] } },
      { added_at: older, track: { id: "single-version", name: "Second Song", artists: [{ id: "spotify-artist", name: "Artist" }] } },
      { added_at: older, track: { id: "no-artist-id", name: "Third", artists: [{ id: null, name: "Artist" }] } },
    ]));

    await expect(run()).resolves.toMatchObject({ updated: 2 });
    expect(await likedIds()).toEqual(["album-version", "third"]);
  });

  it("stops an incremental sync at the timestamp cutoff on the first page", async () => {
    spotify.getSavedTracks.mockResolvedValueOnce(page([saved("first")]));
    await run();
    const filler = Array.from({ length: 48 }, (_, i) => saved(`other-${i}`, "2026-11-30T00:00:00Z"));
    spotify.getSavedTracks.mockClear().mockResolvedValueOnce(page([saved("third", newer), saved("first"), ...filler], 0, 51));

    await expect(run()).resolves.toMatchObject({ full: false, updated: 1, total: 51 });
    expect(spotify.getSavedTracks).toHaveBeenCalledExactlyOnceWith(50, 0);
    expect(await likedIds()).toEqual(["first", "third"]);
    const [state] = await database.db.select().from(appSettings).where(eq(appSettings.key, stateKey));
    expect(state.value).toMatchObject({ lastAddedAt: newer, total: 51 });
  });

  it("reads same-second likes at the cutoff across page boundaries", async () => {
    spotify.getSavedTracks.mockResolvedValueOnce(page([saved("first")]));
    await run();
    const filler = Array.from({ length: 49 }, (_, i) => saved(`other-${i}`, newer));
    spotify.getSavedTracks.mockClear().mockResolvedValueOnce(page([...filler, saved("first")], 0, 51))
      .mockResolvedValueOnce(page([saved("third")], 50, 51));

    await expect(run()).resolves.toMatchObject({ full: false, updated: 1, total: 51 });
    expect(spotify.getSavedTracks.mock.calls).toEqual([[50, 0], [50, 50]]);
    expect(await likedIds()).toEqual(["first", "third"]);
  });

  it("leaves flags and the watermark untouched when the library shrinks during a full scan", async () => {
    const { db } = database;
    await db.update(tracks).set({ spotifyLiked: true }).where(eq(tracks.spotifyId, "third"));
    const filler = Array.from({ length: 50 }, (_, i) => saved(`other-${i}`));
    spotify.getSavedTracks.mockResolvedValueOnce(page(filler, 0, 51))
      .mockResolvedValueOnce(page([saved("first")], 50, 51))
      .mockResolvedValueOnce(page(filler));

    await expect(run()).rejects.toMatchObject({ status: 502 });
    expect(await likedIds()).toEqual(["third"]);
    expect(await db.select().from(appSettings).where(eq(appSettings.key, stateKey))).toEqual([]);
  });

  it.each([saved("third"), saved("first", newer)])("rejects a changed head with the same total (%j)", async (changed) => {
    const { db } = database;
    await db.update(tracks).set({ spotifyLiked: true }).where(eq(tracks.spotifyId, "third"));
    const filler = Array.from({ length: 49 }, (_, i) => saved(`other-${i}`));
    spotify.getSavedTracks.mockResolvedValueOnce(page([saved("first"), ...filler], 0, 51))
      .mockResolvedValueOnce(page([saved("unmatched")], 50, 51))
      .mockResolvedValueOnce(page([changed, ...filler], 0, 51));

    await expect(run()).rejects.toMatchObject({ status: 502 });
    expect(await likedIds()).toEqual(["third"]);
    expect(await db.select().from(appSettings).where(eq(appSettings.key, stateKey))).toEqual([]);
  });

  it("clears unlikes when the library total drops", async () => {
    spotify.getSavedTracks.mockResolvedValueOnce(page([saved("first"), saved("third")]))
      .mockResolvedValueOnce(page([saved("third")]));

    await run();
    await expect(run()).resolves.toMatchObject({ full: true, updated: 1, total: 1 });
    expect(await likedIds()).toEqual(["third"]);
  });

  it("reconciles unlikes with an unchanged total after the daily interval", async () => {
    spotify.getSavedTracks.mockResolvedValueOnce(page([saved("first")]))
      .mockResolvedValueOnce(page([saved("third", newer)]));
    await run();
    await database.db.update(appSettings).set({ value: {
      lastAddedAt: older, lastFullSyncAt: new Date(Date.now() - 25 * 60 * 60_000).toISOString(), total: 1,
    } }).where(eq(appSettings.key, stateKey));

    await expect(run()).resolves.toMatchObject({ full: true, updated: 2, total: 1 });
    expect(await likedIds()).toEqual(["third"]);
  });

  it("skips a concurrent sync before calling Spotify", async () => {
    await database.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(781935501, 3)`);
      await expect(run()).resolves.toEqual({ skipped: true });
    });
    expect(spotify.getSavedTracks).not.toHaveBeenCalled();
  });

  it("aborts without saving flags or a watermark after repeated rate limits", async () => {
    spotify.getSavedTracks.mockResolvedValueOnce(page([saved("first")], 0, 2))
      .mockRejectedValue(new SpotifyError("Limited", 429, Date.now()));

    await expect(run()).rejects.toMatchObject({ status: 429 });
    expect(spotify.getSavedTracks.mock.calls).toEqual([[50, 0], [50, 1], [50, 1]]);
    expect(await likedIds()).toEqual([]);
    expect(await database.db.select().from(appSettings).where(eq(appSettings.key, stateKey))).toEqual([]);
  });
});
