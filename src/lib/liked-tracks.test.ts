import { eq, sql } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getDatabase } from "@/db";
import { albumArtists, albums, appSettings, artists, tracks } from "@/db/schema";
import { likedAlbumsCacheKey, syncLikedTracks } from "@/lib/liked-tracks";
import { SpotifyError, type SpotifyClient, type SpotifySavedTracksPage } from "@/lib/spotify";
import { ignoredLibrarySpotifyIdsKey } from "@/lib/spotify-catalog";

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
    await db.execute(sql`truncate albums, artists, app_settings cascade`);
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

  it("matches a WordPress track title and backfills its album using the explicit primary artist", async () => {
    const { db } = database;
    const spotifyId = "A".repeat(22);
    const spotifyUrl = `https://open.spotify.com/album/${spotifyId}`;
    const [guest] = await db.insert(artists).values({ slug: "guest", name: "Featured guest" }).returning();
    await db.update(albums).set({ title: "Songs That Aren’t Mine\u200f", lockedFields: { spotifyUrl: true } }).where(eq(albums.id, albumId));
    await db.update(albumArtists).set({ position: 1 }).where(eq(albumArtists.albumId, albumId));
    await db.insert(albumArtists).values({ albumId, artistId: guest.id, position: 0, role: "featured" });
    await db.update(tracks).set({ title: "Don’t — “Leave”\u200b" }).where(eq(tracks.spotifyId, "first"));
    const item = saved("alternate-track");
    spotify.getSavedTracks.mockResolvedValueOnce(page([{ ...item, track: {
      ...item.track, name: `Don't - "Leave"`, album: {
        id: spotifyId, name: "Songs That Aren't Mine", artists: item.track.artists, external_urls: { spotify: spotifyUrl },
      },
    } }]));

    await expect(run()).resolves.toMatchObject({ updated: 1 });
    expect(await likedIds()).toEqual(["first"]);
    expect(await db.select().from(albums)).toMatchObject([{ spotifyId, spotifyUrl: null }]);
  });

  it("leaves an ambiguous or ignored Spotify album ID unlinked", async () => {
    const { db } = database;
    const ids = ["A", "B", "C"].map((character) => character.repeat(22));
    await db.insert(appSettings).values({ key: ignoredLibrarySpotifyIdsKey, value: [ids[0]] });
    const item = saved("track");
    const items = ids.map((id) => ({ ...item, track: {
      ...item.track, album: { id, name: "Album", artists: item.track.artists },
    } }));
    spotify.getSavedTracks.mockResolvedValueOnce(page(items));
    await run();
    expect(await db.select().from(albums)).toMatchObject([{ spotifyId: null }]);

    spotify.getSavedTracks.mockResolvedValueOnce(page(items.slice(0, 1)));
    await run();
    expect(await db.select().from(albums)).toMatchObject([{ spotifyId: null }]);
  });

  it("uses co-primary credits in any order while leaving conflicting editions unlinked", async () => {
    const { db } = database;
    const [artist] = await db.select().from(artists);
    const [collaborator] = await db.insert(artists).values({ slug: "collaborator", name: "Collaborator" }).returning();
    const albumSpotifyId = "A".repeat(22);
    await db.update(albums).set({ totalTracks: 5, releaseYear: 2025 }).where(eq(albums.id, albumId));
    await db.update(albumArtists).set({ position: 1 }).where(eq(albumArtists.albumId, albumId));
    await db.insert(albumArtists).values({ albumId, artistId: collaborator.id, position: 0 });
    const [other] = await db.insert(albums).values({ slug: "other", title: "Other Album", totalTracks: 5, releaseYear: 2025 }).returning();
    await db.insert(albumArtists).values({ albumId: other.id, artistId: artist.id, position: 0 });
    const item = saved("first");
    const items = [
      { id: albumSpotifyId, name: "Album", total_tracks: 5, release_date: "2024",
        artists: [...item.track.artists, { id: "spotify-collaborator", name: "Collaborator" }] },
      { id: "B".repeat(22), name: "Other Album", total_tracks: 7, release_date: "2025", artists: item.track.artists },
      { id: "C".repeat(22), name: "Other Album", total_tracks: 5, release_date: "2022", artists: item.track.artists },
    ].map((album) => ({ ...item, track: { ...item.track, album } }));
    spotify.getSavedTracks.mockResolvedValueOnce(page(items));
    await run();
    expect(await db.select().from(albums).where(eq(albums.id, albumId))).toMatchObject([{ spotifyId: albumSpotifyId }]);
    expect(await db.select().from(albums).where(eq(albums.id, other.id))).toMatchObject([{ spotifyId: null }]);
  });

  it.each([{ names: ["Carol"] }, { names: ["Bob", "Carol"] }, { names: [] }])("does not backfill the roster Artist + Bob using collaborators %j", async ({ names }) => {
    const { db } = database;
    const [bob] = await db.insert(artists).values({ slug: "bob", name: "Bob", spotifyId: "spotify-bob" }).returning();
    await db.insert(albumArtists).values({ albumId, artistId: bob.id, position: 1 });
    const item = saved("first");
    spotify.getSavedTracks.mockResolvedValueOnce(page([{ ...item, track: { ...item.track, album: {
      id: "C".repeat(22), name: "Album", artists: [...item.track.artists, ...names.map((name) => ({ id: `spotify-${name.toLowerCase()}`, name }))],
    } } }]));

    await expect(run()).resolves.toMatchObject({ updated: 1 });
    expect(await db.select().from(albums)).toMatchObject([{ id: albumId, spotifyId: null }]);
  });

  it("preserves a concurrent Spotify URL and commits other sync writes after a unique-ID race", async () => {
    const { db } = database;
    const [artist] = await db.select().from(artists);
    const [second] = await db.insert(albums).values({ slug: "second", title: "Second Album" }).returning();
    await db.insert(albumArtists).values({ albumId: second.id, artistId: artist.id, position: 0 });
    const [firstId, secondId] = ["A".repeat(22), "B".repeat(22)];
    const url = "https://open.spotify.com/album/manual";
    const item = saved("first");
    spotify.getSavedTracks.mockResolvedValueOnce(page([[firstId, "Album"], [secondId, "Second Album"]].map(([id, name]) => ({
      ...item, track: { ...item.track, album: { id, name, artists: item.track.artists, external_urls: { spotify: `https://open.spotify.com/album/${id}` } } },
    }))));

    const writerReady = Promise.withResolvers<void>();
    const releaseWriter = Promise.withResolvers<void>();
    const writer = db.transaction(async (tx) => {
      await tx.update(albums).set({ spotifyUrl: url }).where(eq(albums.id, albumId));
      await tx.insert(albums).values({ slug: "concurrent", title: "Concurrent", spotifyId: secondId });
      writerReady.resolve();
      await releaseWriter.promise;
    });
    await writerReady.promise;
    const sync = run();
    try {
      await vi.waitFor(async () => {
        const activity = await db.execute(sql`select 1 from pg_stat_activity where datname = current_database()
          and wait_event_type = 'Lock' and (query like '%for update%' or query like 'update "albums"%')`);
        expect(activity.rowCount).toBeGreaterThan(0);
      }, { timeout: 3_000 });
    } finally {
      releaseWriter.resolve();
      await writer;
    }
    await expect(sync).resolves.toMatchObject({ full: true, updated: 1, total: 2 });
    expect(await likedIds()).toEqual(["first"]);
    expect(await db.select().from(albums).where(eq(albums.id, albumId))).toMatchObject([{ spotifyId: firstId, spotifyUrl: url }]);
    expect(await db.select().from(albums).where(eq(albums.id, second.id))).toMatchObject([{ spotifyId: null }]);
    expect(await db.select().from(appSettings).where(eq(appSettings.key, likedAlbumsCacheKey)))
      .toMatchObject([{ value: { [firstId]: { spotifyId: firstId }, [secondId]: { spotifyId: secondId } } }]);
  });

  it("lets an editor holding an album lock update its tracks while backfill waits", async () => {
    const { db } = database;
    const spotifyId = "A".repeat(22);
    const item = saved("first");
    spotify.getSavedTracks.mockResolvedValueOnce(page([{ ...item, track: {
      ...item.track, album: { id: spotifyId, name: "Album", artists: item.track.artists },
    } }]));
    const editorReady = Promise.withResolvers<void>();
    const editor = db.transaction(async (tx) => {
      await tx.select({ id: albums.id }).from(albums).where(eq(albums.id, albumId)).for("update");
      await tx.execute(sql`set local lock_timeout = '1s'`);
      editorReady.resolve();
      await vi.waitFor(async () => {
        const activity = await db.execute(sql`select 1 from pg_stat_activity where datname = current_database()
          and wait_event_type = 'Lock' and query like '%for update%'`);
        expect(activity.rowCount).toBeGreaterThan(0);
      }, { timeout: 3_000 });
      await tx.update(tracks).set({ title: "Edited title" }).where(eq(tracks.spotifyId, "first"));
    });
    await editorReady.promise;
    const [, sync] = await Promise.all([editor, run()]);
    expect(sync).toMatchObject({ full: true, updated: 1 });
    expect(await db.select().from(albums)).toMatchObject([{ id: albumId, spotifyId }]);
    expect(await db.select().from(tracks).where(eq(tracks.spotifyId, "first")))
      .toMatchObject([{ title: "Edited title", spotifyLiked: true }]);
  });

  it("stops an incremental sync at the timestamp cutoff on the first page", async () => {
    const filler = Array.from({ length: 49 }, (_, i) => saved(`other-${i}`, "2026-11-30T00:00:00Z"));
    spotify.getSavedTracks.mockResolvedValueOnce(page([saved("first"), ...filler]));
    await run();
    spotify.getSavedTracks.mockClear().mockResolvedValueOnce(page([saved("third", newer), saved("first"), ...filler.slice(0, 48)], 0, 51));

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

  it("reconciles an unlike immediately when it is replaced by a newer like", async () => {
    spotify.getSavedTracks.mockResolvedValueOnce(page([saved("first")]))
      .mockResolvedValueOnce(page([saved("third", newer)]));

    await run();
    await expect(run()).resolves.toMatchObject({ full: true, updated: 2, total: 1 });
    expect(await likedIds()).toEqual(["third"]);
  });

  it("reconciles a same-second swap with an unchanged total", async () => {
    spotify.getSavedTracks.mockResolvedValueOnce(page([saved("first")]))
      .mockResolvedValueOnce(page([saved("third")]));
    await run();
    await expect(run()).resolves.toMatchObject({ full: true, updated: 2, total: 1 });
    expect(await likedIds()).toEqual(["third"]);
  });

  it("continues through the cutoff and remaining pages when net additions hide an unlike", async () => {
    const earlier = "2026-11-30T00:00:00Z";
    const filler = Array.from({ length: 48 }, (_, index) => saved(`old-${index}`, earlier));
    spotify.getSavedTracks.mockResolvedValueOnce(page([saved("boundary"), saved("first", earlier), ...filler]));
    await run();
    const firstPage = page([saved("third", newer), saved("album-version", newer), saved("boundary"), ...filler.slice(0, 47)], 0, 51);
    spotify.getSavedTracks.mockClear().mockResolvedValueOnce(firstPage)
      .mockResolvedValueOnce(page(filler.slice(47), 50, 51)).mockResolvedValueOnce(firstPage);

    await expect(run()).resolves.toMatchObject({ full: true, updated: 3, total: 51 });
    expect(await likedIds()).toEqual(["album-version", "third"]);
    expect(spotify.getSavedTracks.mock.calls).toEqual([[50, 0], [50, 50], [50, 0]]);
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
