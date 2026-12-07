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
    spotify.getSavedTracks
      .mockResolvedValueOnce(page([{ ...first, track: { ...first.track, linked_from: { id: "first" } } }, ...filler], 0, 52))
      .mockResolvedValueOnce(page([
        { ...single, track: { ...single.track, name: "  SECOND   song " } },
        { ...saved("different-third"), track: { id: "different-third", name: "Third", artists: [{ id: "other", name: "Other" }] } },
      ], 50, 52));

    await expect(run()).resolves.toMatchObject({ full: true, updated: 2, total: 52 });
    expect(spotify.getSavedTracks.mock.calls).toEqual([[50, 0], [50, 50]]);
    expect(await likedIds()).toEqual(["first", "album-version"]);
  });

  it("stops an incremental sync at the timestamp cutoff on the first page", async () => {
    spotify.getSavedTracks.mockResolvedValueOnce(page([saved("first")]));
    await run();
    const filler = Array.from({ length: 48 }, (_, i) => saved(`other-${i}`));
    spotify.getSavedTracks.mockClear().mockResolvedValueOnce(page([saved("third", newer), saved("first"), ...filler], 0, 51));

    await expect(run()).resolves.toMatchObject({ full: false, updated: 1, total: 51 });
    expect(spotify.getSavedTracks).toHaveBeenCalledExactlyOnceWith(50, 0);
    expect(await likedIds()).toEqual(["first", "third"]);
    const [state] = await database.db.select().from(appSettings).where(eq(appSettings.key, stateKey));
    expect(state.value).toMatchObject({ lastAddedAt: newer, total: 51 });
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
