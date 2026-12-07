import { asc, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getDatabase } from "@/db";
import { albumArtists, albums, appSettings, artists, inProgressTracks, jobs, listenEvents, playbackState, tracks } from "@/db/schema";
import { POST as libraryAction } from "@/app/api/admin/albums/[id]/library/route";
import { POST as publishAlbum } from "@/app/api/admin/albums/[id]/publish/route";
import { GET as authorizeSpotify } from "@/app/api/admin/spotify/authorize/route";
import { GET as spotifyCallback } from "@/app/api/admin/spotify/callback/route";
import { POST as syncLikedTracksRoute } from "@/app/api/admin/spotify/sync-liked-tracks/route";
import { queueMissingMetadataVectors, runCatalogJobs } from "@/lib/catalog-jobs";
import { notifyAlbumPendingReview } from "@/lib/discord";
import { getSpotifyClient, spotifyScopes, type SpotifyAlbum, type SpotifyPlayback } from "@/lib/spotify";
import { getNowPlaying } from "@/lib/stats";
import { isTrackComplete, pollSpotifyPlayback, qualifiesForAlbumTracking, runDailySpotifyLibrarySync, runManualSpotifyLibrarySync, syncSavedLibrary } from "@/lib/tracker";

const { admin, jar } = vi.hoisted(() => ({
  admin: { signedIn: true, sessionId: "session-a" },
  jar: { get: vi.fn(), set: vi.fn() },
}));

vi.mock("next/headers", () => ({ cookies: async () => jar, headers: () => new Headers() }));
vi.mock("@/lib/auth", async (importOriginal) => {
  const auth = await importOriginal<typeof import("@/lib/auth")>();
  return {
    ...auth,
    getAdminSession: async () => admin.signedIn ? { id: admin.sessionId, expiresAt: new Date(Date.now() + 3_600_000) } : null,
    requireAdminApi: async () => admin.signedIn ? null : auth.adminJson({ error: "Authentication required." }, 401),
  };
});

vi.mock("@/lib/enrichment/media-download", () => ({
  fetchRemoteImage: vi.fn().mockRejectedValue(new Error("Offline")),
}));

const dbUrl = process.env.ALBUMLOG_TEST_TRACKER_DATABASE_URL;
const origin = "https://albumlog.test";
const webhook = "https://discord.com/api/webhooks/test/secret";
const artist = { id: "artist-1", name: "Primary Artist" };
const request = vi.fn<typeof fetch>();

function makeAlbum(id: string, trackCount = 10): SpotifyAlbum {
  return {
    id,
    name: `Album ${id}`,
    artists: [artist],
    album_type: "album",
    release_date: "2026-06-15",
    images: [{ url: "https://i.scdn.co/image/cover" }],
    total_tracks: trackCount,
    tracks: Array.from({ length: trackCount }, (_, index) => ({
      type: "track", id: `${id}-track-${index + 1}`, name: `Track ${index + 1}`, duration_ms: 240_000,
      disc_number: 1, track_number: index + 1, explicit: false, artists: [artist],
    })),
  };
}

function current(album: SpotifyAlbum, trackNumber: number, progressMs: number, playing = true): SpotifyPlayback {
  const { tracks, ...details } = album;
  return {
    is_playing: playing, progress_ms: progressMs, item: { ...tracks[trackNumber - 1], album: details },
    context: { type: "album", uri: album.uri ?? `spotify:album:${album.id}` }, shuffle_state: false,
  };
}

function spotifyResponse(album: SpotifyAlbum) {
  const { tracks, ...details } = album;
  return Response.json({ ...details, tracks: { offset: 0, items: tracks, next: null } });
}

function manageLibrary(id: string, action: string, headers: HeadersInit = {}) {
  const requestHeaders = new Headers({ Origin: origin, "Content-Type": "application/json" });
  new Headers(headers).forEach((value, name) => requestHeaders.set(name, value));
  return libraryAction(new Request(`${origin}/api/admin/albums/${id}/library`, {
    method: "POST", headers: requestHeaders, body: JSON.stringify({ action }),
  }), { params: Promise.resolve({ id }) });
}

describe("track completion", () => {
  it.each([
    [192_000, 240_000, true], [191_999, 240_000, false],
    [60_000, 90_000, true], [59_999, 90_000, false],
    [0, 15_000, false], [0, 0, false], [1_000, 20_000, false], [10_000, 20_000, true],
  ])("checks %i ms played out of %i ms", (position, duration, complete) => {
    expect(isTrackComplete(position, duration)).toBe(complete);
  });
});

const casualPlaybackCases = [
  { mode: "playlist", context: { type: "playlist", uri: "spotify:playlist:mix" } },
  { mode: "DJ or autoplay", context: null },
  { mode: "different album", context: { type: "album", uri: "spotify:album:other" } },
  { mode: "shuffle", shuffle_state: true },
  { mode: "single", single: true },
] satisfies ({ mode: string; single?: boolean } & Partial<SpotifyPlayback>)[];

function casualPlayback(album: SpotifyAlbum, scenario: (typeof casualPlaybackCases)[number]): SpotifyPlayback {
  const playback = current(scenario.single ? { ...album, album_type: "single" } : album, 1, 210_000);
  return {
    ...playback, context: scenario.context === undefined ? playback.context : scenario.context,
    shuffle_state: scenario.shuffle_state ?? playback.shuffle_state,
  };
}

describe("album playback qualification", () => {
  it.each(casualPlaybackCases)("rejects $mode", (scenario) => {
    expect(qualifiesForAlbumTracking(casualPlayback(makeAlbum("casual"), scenario))).toBe(false);
  });

  it("uses the supplied album URI and requires active playback", () => {
    const album = { ...makeAlbum("uri"), uri: "spotify:album:canonical" };
    const playback = current(album, 1, 10_000);
    expect(qualifiesForAlbumTracking(playback)).toBe(true);
    expect(qualifiesForAlbumTracking({ ...playback, context: { type: "album", uri: "spotify:album:uri" } })).toBe(false);
    expect(qualifiesForAlbumTracking({ ...playback, is_playing: false })).toBe(false);
    expect(qualifiesForAlbumTracking({ ...playback, shuffle_state: undefined })).toBe(false);
    expect(qualifiesForAlbumTracking({ ...playback, progress_ms: 240_001 })).toBe(false);
  });
});

// Use a dedicated empty, migrated database. These tests reset playback and library tables between cases.
describe.skipIf(!dbUrl)("Spotify tracking with PostgreSQL and mocked HTTP", () => {
  let db: ReturnType<typeof getDatabase>["db"];
  let now: number;
  let playback: SpotifyPlayback | null;

  beforeEach(async () => {
    vi.stubEnv("DATABASE_URL", dbUrl);
    vi.stubEnv("SPOTIFY_ACCESS_TOKEN", "tracker-token");
    vi.stubEnv("SPOTIFY_REFRESH_TOKEN", "");
    vi.stubEnv("DISCORD_WEBHOOK_URL", webhook);
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", origin);
    vi.stubGlobal("fetch", request);
    vi.spyOn(Date, "now").mockImplementation(() => now);
    now = Date.UTC(2026, 11, 6);
    playback = null;
    admin.signedIn = true;
    admin.sessionId = "session-a";
    jar.get.mockReset();
    jar.set.mockReset();
    request.mockReset();

    db = getDatabase().db;
    await db.execute(sql`truncate table albums, artists, app_settings, jobs, playback_state cascade`);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  afterAll(async () => {
    vi.stubEnv("DATABASE_URL", dbUrl);
    await getDatabase().pool.end();
    vi.unstubAllEnvs();
  });

  function servePlayback(album: SpotifyAlbum, { albumStatus = 200 }: { albumStatus?: number } = {}) {
    request.mockImplementation(async (url) => {
      if (url === webhook) return new Response(null, { status: 204 });
      if (String(url) === "https://api.spotify.com/v1/me/player?additional_types=track,episode") {
        return playback ? Response.json(playback) : new Response(null, { status: 204 });
      }
      if (String(url).endsWith(`/albums/${album.id}`)) {
        return albumStatus === 200 ? spotifyResponse(album) : new Response(null, { status: albumStatus });
      }
      if (["musicbrainz.org", "itunes.apple.com"].includes(new URL(String(url)).hostname)) return Response.json({});
      throw new Error("Unexpected HTTP request");
    });
  }

  async function observe(next: SpotifyPlayback | null, elapsed = 30_000) {
    now += elapsed;
    playback = next;
    return pollSpotifyPlayback(db, getSpotifyClient(), notifyAlbumPendingReview);
  }

  async function albumRow(id: string) {
    const [row] = await db.select().from(albums).where(eq(albums.spotifyId, id));
    return row;
  }

  const webhookCalls = () => request.mock.calls.filter(([url]) => url === webhook);

  it("tracks immediately and retries tracklist hydration without requeuing audio", async () => {
    const album = makeAlbum("6jaL3NSaRM2b2shvafGB1w");
    servePlayback(album, { albumStatus: 503 });
    await observe(current(album, 1, 65_000));
    await observe(current(album, 1, 95_000));

    const tracked = await albumRow(album.id);
    expect(tracked).toMatchObject({ status: "in_progress", listenCount: 0, totalTracks: 10, releaseYear: 2026 });
    expect(await db.select().from(artists)).toMatchObject([{ spotifyId: artist.id, name: artist.name }]);
    expect(await db.select().from(albumArtists)).toMatchObject([{ albumId: tracked.id, position: 0 }]);
    expect(await db.$count(tracks, eq(tracks.albumId, tracked.id))).toBe(0);
    expect(await db.select().from(inProgressTracks)).toMatchObject([{ albumId: tracked.id, playedMs: 95_000, completed: false }]);
    expect(await db.select().from(jobs).orderBy(asc(jobs.type))).toMatchObject([
      { type: "embed_audio", status: "pending", payload: { albumId: tracked.id } },
      { type: "enrich_album", status: "pending", payload: { albumId: tracked.id } },
    ]);
    expect(await db.select().from(playbackState)).toMatchObject([{
      albumId: tracked.id, trackSpotifyId: album.tracks[0].id, positionMs: 95_000, durationMs: 240_000, isPlaying: true,
      lastPolledAt: new Date(now),
    }]);
    expect(await db.select().from(appSettings).where(eq(appSettings.key, "live_playback"))).toMatchObject([{
      value: { trackTitle: "Track 1", artistName: artist.name, coverUrl: album.images[0].url, albumId: tracked.id },
    }]);
    expect(request.mock.calls.filter(([url]) => String(url).endsWith(`/albums/${album.id}`))).toHaveLength(0);
    await db.update(jobs).set({ runAfter: new Date(now) });
    await runCatalogJobs(db);
    expect(await db.select().from(jobs).where(eq(jobs.type, "enrich_album"))).toMatchObject([{
      status: "pending", attempts: 1, runAfter: new Date(now + 30_000),
    }]);
    expect(await db.$count(tracks, eq(tracks.albumId, tracked.id))).toBe(0);
    expect(await albumRow(album.id)).toMatchObject({ status: "in_progress" });
    servePlayback(album);
    await observe(current(album, 1, 125_000));
    await runCatalogJobs(db);
    expect(await db.select().from(jobs).orderBy(asc(jobs.type))).toMatchObject([
      { type: "embed_audio", status: "pending" }, { type: "enrich_album", status: "completed", attempts: 2 },
    ]);
    expect(await db.$count(tracks, eq(tracks.albumId, tracked.id))).toBe(10);
    expect(webhookCalls()).toHaveLength(0);
  });

  it.each(casualPlaybackCases)("shows $mode live without tracking", async (scenario) => {
    const album = makeAlbum("casual", 1);
    const next = casualPlayback(album, scenario);
    const expected = {
      isPlaying: true, isAlbumListening: false,
      contextType: next.context?.type ?? null, shuffleState: Boolean(next.shuffle_state),
    };
    servePlayback(album);
    await observe(next);
    expect(await albumRow(album.id)).toBeUndefined();
    await db.insert(albums).values({ title: album.name, slug: album.id, spotifyId: album.id, status: "listen_to" });
    await observe(next);

    expect(await albumRow(album.id)).toMatchObject({ status: "listen_to", listenCount: 0 });
    expect(await db.select().from(playbackState)).toMatchObject([{ isPlaying: true, trackSpotifyId: next.item?.id }]);
    expect(await db.select().from(appSettings).where(eq(appSettings.key, "live_playback")))
      .toMatchObject([{ value: { ...expected, cursor: null } }]);
    expect(await getNowPlaying(now)).toMatchObject(expected);
    expect(await db.$count(jobs)).toBe(0);
    expect(await db.$count(inProgressTracks)).toBe(0);
    expect(await db.$count(listenEvents)).toBe(0);
  });

  it.each([
    { elapsed: 35_500, staleContext: false, outro: false, completedListens: 1 },
    { elapsed: 10_000, staleContext: false, outro: false, completedListens: 0 },
    { elapsed: 35_500, staleContext: true, outro: false, completedListens: 1 },
    { elapsed: 40_500, staleContext: true, outro: true, completedListens: 1 },
    { elapsed: 35_500, staleContext: true, outro: true, completedListens: 0 },
  ])("credits the prior album on autoplay when timing fits ($elapsed ms, stale context $staleContext, outro $outro)", async ({
    elapsed, staleContext, outro, completedListens,
  }) => {
    const album = makeAlbum("album-ending", outro ? 2 : 1);
    album.tracks[0].duration_ms = 60_000;
    const autoplay = makeAlbum("autoplay", 1);
    servePlayback(album);
    const previous = current(album, 1, 25_000);
    await observe(previous);
    const tracked = await albumRow(album.id);
    if (outro) {
      album.tracks[1].duration_ms = 5_000;
      await db.insert(tracks).values(album.tracks.map((item) => ({
        albumId: tracked.id, trackNumber: item.track_number, title: item.name, spotifyId: item.id, durationMs: item.duration_ms,
      })));
    }
    expect(await getNowPlaying(now)).toMatchObject({
      isPlaying: true, isAlbumListening: true, contextType: "album", shuffleState: false,
    });

    expect(await observe({ ...current(autoplay, 1, 500), context: staleContext ? previous.context : null }, elapsed))
      .toEqual({ isPlaying: true, completedListens });
    expect(await albumRow(album.id)).toMatchObject({ listenCount: completedListens });
    expect(await db.select().from(listenEvents)).toMatchObject(completedListens ? [
      { albumId: tracked.id, tracksPlayed: album.total_tracks, totalTracks: album.total_tracks },
    ] : []);
    expect(await albumRow(autoplay.id)).toBeUndefined();
    expect(await getNowPlaying(now)).toMatchObject({
      isPlaying: true, isAlbumListening: false, track: { spotifyTrackId: autoplay.tracks[0].id },
    });
  });

  it.each([
    { elapsed: 40_500, qualified: true, listens: 1 },
    { elapsed: 35_500, qualified: true, listens: 0 },
    { elapsed: 40_500, qualified: false, listens: 1 },
    { elapsed: 35_500, qualified: false, listens: 0 },
  ])("credits a short outro only when timing fits (switch $qualified, $elapsed ms)", async ({ elapsed, qualified, listens }) => {
    const album = makeAlbum("prior-outro", 2);
    album.tracks[0].duration_ms = 60_000;
    album.tracks[1].duration_ms = 5_000;
    const next = qualified ? makeAlbum("outro-next", 1) : album;
    servePlayback(album);
    await observe(current(album, 1, 25_000));
    const row = await albumRow(album.id);
    await db.insert(tracks).values(album.tracks.map((item) => ({
      albumId: row.id, trackNumber: item.track_number, title: item.name, spotifyId: item.id, durationMs: item.duration_ms,
    })));

    expect(await observe(current(next, 1, 500), elapsed)).toMatchObject({ completedListens: listens });
    expect(await albumRow(album.id)).toMatchObject({ listenCount: listens });
    expect(await db.select().from(listenEvents)).toMatchObject(listens ? [{ albumId: row.id, tracksPlayed: 2, totalTracks: 2 }] : []);
  });

  it("sanitizes Spotify strings and skips tracking progress beyond the item duration", async () => {
    const album = makeAlbum("nul\0-album", 1);
    album.name = "Nul\0 Album";
    album.artists = [{ id: "artist\0-id", name: "Nul\0 Artist" }];
    album.tracks[0].name = "Nul\0 Track";
    album.tracks[0].artists = album.artists;
    servePlayback(album);

    expect(await observe(current(album, 1, 2_000_000))).toEqual({ isPlaying: true, completedListens: 0 });
    expect(await db.select().from(albums)).toEqual([]);
    expect(await db.select().from(playbackState)).toMatchObject([{
      positionMs: null, trackSpotifyId: "nul-album-track-1",
    }]);

    await observe(current(album, 1, 10_000));
    expect(await albumRow("nul-album")).toMatchObject({ title: "Nul Album", listenCount: 0 });
    expect(await db.select().from(artists)).toMatchObject([{ spotifyId: "artist-id", name: "Nul Artist" }]);
    expect(await db.select().from(inProgressTracks)).toMatchObject([{ trackSpotifyId: "nul-album-track-1", playedMs: 10_000 }]);
    expect(await db.select().from(appSettings).where(eq(appSettings.key, "live_playback"))).toMatchObject([{
      value: { trackTitle: "Nul Track", albumTitle: "Nul Album", artistName: "Nul Artist" },
    }]);
  });

  it.each([
    { mode: "shuffle", change: { shuffle_state: true } },
    { mode: "playlist", change: { context: { type: "playlist", uri: "spotify:playlist:mix" } } },
  ])("keeps a single listen when the same track switches briefly to $mode", async ({ change }) => {
    const album = makeAlbum("mode-change", 1);
    servePlayback(album);
    expect(await observe(current(album, 1, 196_000))).toMatchObject({ completedListens: 1 });
    expect(await observe({ ...current(album, 1, 216_000), ...change }, 20_000)).toMatchObject({ completedListens: 0 });
    expect(await observe(current(album, 1, 226_000), 10_000)).toMatchObject({ completedListens: 0 });
    expect(await albumRow(album.id)).toMatchObject({ listenCount: 1 });
    expect(await db.$count(listenEvents)).toBe(1);
  });

  it("publishes at 9 of 10 tracks, records the event, clears progress, and sends one webhook", async () => {
    const album = makeAlbum("threshold");
    servePlayback(album);
    for (let track = 1; track <= 8; track++) await observe(current(album, track, 192_000));

    expect(await albumRow(album.id)).toMatchObject({ status: "in_progress", listenCount: 0 });
    expect(await db.$count(listenEvents)).toBe(0);
    expect(webhookCalls()).toHaveLength(0);
    await observe(current(album, 9, 192_000));
    const listenedAt = new Date(now);
    await observe(current(album, 9, 225_000));
    await observe(current(album, 10, 195_000));

    const tracked = await albumRow(album.id);
    expect(tracked).toMatchObject({
      status: "pending_review", listenCount: 1, firstListenedAt: listenedAt, lastListenedAt: listenedAt,
    });
    const [event] = await db.select().from(listenEvents);
    expect(event).toMatchObject({ albumId: tracked.id, source: "spotify", listenedAt, tracksPlayed: 9, totalTracks: 10 });
    expect(event.completionRatio).toBeCloseTo(0.9);
    expect(await db.$count(inProgressTracks)).toBe(0);
    expect(webhookCalls()).toHaveLength(1);
    expect(JSON.parse(String(webhookCalls()[0][1]?.body))).toMatchObject({
      embeds: [{ title: album.name, url: `${origin}/admin/albums/${tracked.id}`, description: "Ready for review" }],
    });
  });

  it("records pending and reviewed relistens without recounting repeated or paused samples", async () => {
    const album = makeAlbum("relisten", 1);
    servePlayback(album);
    await observe(current(album, 1, 210_000));
    const firstListenedAt = new Date(now);
    await observe(current(album, 1, 218_000, false));
    await observe(null);
    await observe(current(album, 1, 225_000));
    expect(await albumRow(album.id)).toMatchObject({ status: "pending_review", listenCount: 1 });

    await observe(current(album, 1, 5_000));
    await observe(current(album, 1, 201_000));
    expect(await albumRow(album.id)).toMatchObject({ status: "pending_review", listenCount: 2 });
    await db.update(albums).set({ status: "reviewed" }).where(eq(albums.spotifyId, album.id));
    await observe(current(album, 1, 10_000));
    await observe(current(album, 1, 220_000));

    expect(await albumRow(album.id)).toMatchObject({
      status: "reviewed", listenCount: 3, firstListenedAt, lastListenedAt: new Date(now),
    });
    expect(await db.$count(listenEvents)).toBe(3);
    expect(webhookCalls()).toHaveLength(1);
  });

  it("credits a track boundary when 30-second polls span the end of a short track", async () => {
    const album = makeAlbum("boundary", 2);
    album.tracks[0].duration_ms = 60_000;
    servePlayback(album);
    await observe(current(album, 1, 29_000));
    await observe(current(album, 2, 500));
    expect(await db.select().from(inProgressTracks).where(eq(inProgressTracks.trackSpotifyId, "boundary-track-1")))
      .toMatchObject([{ playedMs: 60_000, completed: true }]);
  });

  it("recognizes a single-track album wrap after the new pass has passed 30 seconds", async () => {
    const album = makeAlbum("repeat", 1);
    album.tracks[0].duration_ms = 80_000;
    servePlayback(album);
    await observe(current(album, 1, 72_000));
    await observe(current(album, 1, 36_000), 44_000);
    expect(await albumRow(album.id)).toMatchObject({ listenCount: 1 });
    expect(await observe(current(album, 1, 66_000))).toMatchObject({ completedListens: 1 });
    expect(await albumRow(album.id)).toMatchObject({ listenCount: 2 });
    expect(webhookCalls()).toHaveLength(1);
  });

  it("credits an entirely missed short track when the transition timing fits the tracklist", async () => {
    const album = makeAlbum("missed", 3);
    album.tracks[0].duration_ms = 60_000;
    servePlayback(album);
    const [row] = await db.insert(albums).values({ title: album.name, slug: album.id, spotifyId: album.id }).returning();
    await db.insert(tracks).values(album.tracks.map((item) => ({
      albumId: row.id, trackNumber: item.track_number, title: item.name, spotifyId: item.id,
      durationMs: item.track_number === 2 ? 10_000 : item.duration_ms,
    })));
    await observe(current(album, 1, 25_000));
    await observe(current(album, 3, 500), 45_500);
    expect(await db.select().from(inProgressTracks).where(eq(inProgressTracks.completed, true)))
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ trackSpotifyId: album.tracks[0].id, playedMs: 60_000 }),
        expect.objectContaining({ trackSpotifyId: album.tracks[1].id, playedMs: 10_000 }),
      ]));
  });

  it("counts a multi-track wrap that skips the album's short opening track", async () => {
    const album = makeAlbum("album-wrap", 3);
    album.tracks[0].duration_ms = 10_000;
    album.tracks[1].duration_ms = 120_000;
    album.tracks[2].duration_ms = 100_000;
    servePlayback(album);
    const [row] = await db.insert(albums).values({ title: album.name, slug: album.id, spotifyId: album.id }).returning();
    await db.insert(tracks).values(album.tracks.map((item) => ({
      albumId: row.id, trackNumber: item.track_number, title: item.name, spotifyId: item.id, durationMs: item.duration_ms,
    })));

    await observe(current(album, 1, 8_000));
    await observe(current(album, 2, 95_000));
    await observe(current(album, 3, 90_000));
    expect(await albumRow(album.id)).toMatchObject({ listenCount: 1 });
    await observe(current(album, 2, 40_000), 60_000);
    expect(await db.select().from(inProgressTracks).where(eq(inProgressTracks.completed, true))).toMatchObject([
      { trackSpotifyId: album.tracks[0].id, playedMs: 10_000 },
    ]);
    await observe(current(album, 2, 95_000), 55_000);
    await observe(current(album, 3, 90_000));
    expect(await albumRow(album.id)).toMatchObject({ listenCount: 2 });
    expect(webhookCalls()).toHaveLength(1);
  });

  it.each([
    { durations: [15_000, 15_000], from: 4_000, to: 4_000, elapsed: 30_000, listens: 1 },
    { durations: [9_000, 6_000], from: 4_000, to: 4_000, elapsed: 30_000, listens: 1 },
    { durations: [15_000, 1_000], from: 14_000, to: 14_000, elapsed: 16_000, listens: 1 },
    { durations: [15_000, 15_000], from: 9_000, to: 1_000, elapsed: 22_000, listens: 1 },
    { durations: [15_000, 15_000], from: 9_000, to: 1_000, elapsed: 16_000, listens: 0 },
  ])("infers a same-track album wrap from $from to $to in $elapsed ms", async ({
    durations, from, to, elapsed, listens,
  }) => {
    const album = makeAlbum("same-track-wrap", 2);
    for (const [index, duration] of durations.entries()) album.tracks[index].duration_ms = duration;
    servePlayback(album);
    const [row] = await db.insert(albums).values({ title: album.name, slug: album.id, spotifyId: album.id }).returning();
    await db.insert(tracks).values(album.tracks.map((item) => ({
      albumId: row.id, trackNumber: item.track_number, title: item.name, spotifyId: item.id, durationMs: item.duration_ms,
    })));

    await observe(current(album, 1, from));
    expect(await observe(current(album, 1, to), elapsed)).toMatchObject({ completedListens: listens });
    expect(await albumRow(album.id)).toMatchObject({ listenCount: listens });
    expect(await db.select().from(listenEvents)).toMatchObject(listens ? [{ tracksPlayed: 2, totalTracks: 2 }] : []);
  });

  it("does not recount a track transition after Publish now recorded that listen", async () => {
    const first = makeAlbum("before-manual-publish", 1);
    first.tracks[0].duration_ms = 60_000;
    const next = makeAlbum("after-manual-publish", 1);
    servePlayback(first);
    await observe(current(first, 1, 25_000));
    const row = await albumRow(first.id);
    const publish = await publishAlbum(new Request(`${origin}/api/admin/albums/${row.id}/publish`, {
      method: "POST", headers: { Origin: origin },
    }), { params: Promise.resolve({ id: row.id }) });
    expect(publish.status).toBe(200);

    await observe(current(next, 1, 500), 35_500);
    expect(await albumRow(first.id)).toMatchObject({ status: "pending_review", listenCount: 1 });
    expect(await db.select().from(listenEvents).where(eq(listenEvents.albumId, row.id))).toMatchObject([
      { source: "manual" },
    ]);
    expect(webhookCalls()).toHaveLength(1);
  });

  it("stores active non-catalog playback and goes idle on 204", async () => {
    const local = makeAlbum("local");
    const { item } = current(local, 1, 75_000);
    if (item?.type !== "track") throw new Error("Expected a track fixture");
    servePlayback(local);
    await observe({ is_playing: true, progress_ms: 75_000, item: { ...item, is_local: true } });
    expect(await db.$count(albums)).toBe(0);
    expect(await db.select().from(appSettings).where(eq(appSettings.key, "live_playback"))).toMatchObject([{
      value: { albumId: null, trackTitle: "Track 1", artistName: artist.name, isPlaying: true },
    }]);
    await observe(null);
    expect(await db.select().from(playbackState)).toMatchObject([{
      albumId: null, positionMs: null, isPlaying: false, lastPolledAt: new Date(now),
    }]);
  });

  it("syncs saved album pages without changing hidden or advanced albums", async () => {
    const hidden = makeAlbum("hidden");
    const reviewed = makeAlbum("reviewed");
    const queued = makeAlbum("queued");
    await db.insert(albums).values([
      { title: "Hidden", slug: "hidden", spotifyId: hidden.id, hidden: true, status: "in_progress" },
      { title: "Reviewed", slug: "reviewed", spotifyId: reviewed.id, status: "reviewed" },
    ]);
    const saved = (album: SpotifyAlbum) => ({ album });
    request.mockResolvedValueOnce(Response.json({ items: [saved(hidden), saved(queued)], next: "next", offset: 0 }));
    request.mockResolvedValueOnce(Response.json({ items: [saved(reviewed)], next: null, offset: 2 }));
    expect(await syncSavedLibrary(db, getSpotifyClient())).toEqual({ imported: 1 });
    expect(request.mock.calls.map(([url]) => new URL(String(url)).search)).toEqual(["?limit=50&offset=0", "?limit=50&offset=2"]);
    expect(await albumRow(hidden.id)).toMatchObject({ hidden: true, status: "in_progress" });
    expect(await albumRow(reviewed.id)).toMatchObject({ status: "reviewed" });
    const added = await albumRow(queued.id);
    expect(added.status).toBe("listen_to");
    expect(added.metadataVec).toHaveLength(384);
    expect(await db.select().from(albumArtists)).toMatchObject([{ albumId: added.id }]);

    expect(await db.select().from(jobs)).toMatchObject([
      { type: "enrich_album", status: "pending", payload: { albumId: added.id } },
    ]);

    await db.update(jobs).set({ status: "running" }).where(eq(jobs.type, "enrich_album"));
    servePlayback(queued);
    await observe(current(queued, 1, 90_000));
    expect(await albumRow(queued.id)).toMatchObject({ status: "in_progress" });
    expect(await db.select().from(jobs).orderBy(asc(jobs.type))).toMatchObject([
      { type: "embed_audio", status: "pending" }, { type: "enrich_album", status: "running" },
    ]);
  });

  it("runs one daily library scan and starts a fresh cooldown after a manual sync", async () => {
    const dayMs = 24 * 60 * 60_000;
    const getSavedAlbums = vi.fn().mockResolvedValue({ items: [], next: null, offset: 0 });
    const spotify = { getSavedAlbums };

    const results = await Promise.all([
      runDailySpotifyLibrarySync(db, spotify),
      runDailySpotifyLibrarySync(db, spotify),
    ]);
    expect(results).toContainEqual({ imported: 0 });
    expect(results).toContain(undefined);
    expect(getSavedAlbums).toHaveBeenCalledTimes(1);

    now += dayMs - 1;
    expect(await runDailySpotifyLibrarySync(db, spotify)).toBeUndefined();
    expect(getSavedAlbums).toHaveBeenCalledTimes(1);
    expect(await runManualSpotifyLibrarySync(db, spotify)).toEqual({ imported: 0 });
    now += 1;
    expect(await runDailySpotifyLibrarySync(db, spotify)).toBeUndefined();
    expect(getSavedAlbums).toHaveBeenCalledTimes(2);

    now += dayMs - 1;
    getSavedAlbums.mockRejectedValueOnce(new Error("Spotify unavailable"));
    await expect(runDailySpotifyLibrarySync(db, spotify)).rejects.toThrow("Spotify unavailable");
    expect(await runDailySpotifyLibrarySync(db, spotify)).toEqual({ imported: 0 });
    expect(getSavedAlbums).toHaveBeenCalledTimes(4);
  });

  it("rejects a Spotify saved-album page that repeats the prior offset", async () => {
    const repeated = { items: [{ album: null, added_at: "2026-12-01T00:00:00Z" }], next: "next", offset: 0 };
    const getSavedAlbums = vi.fn().mockResolvedValue({ items: [], next: null, offset: 1 })
      .mockResolvedValueOnce(repeated).mockResolvedValueOnce(repeated);
    await expect(syncSavedLibrary(db, { getSavedAlbums })).rejects.toMatchObject({ status: 502 });
    expect(getSavedAlbums.mock.calls).toEqual([[50, 0], [50, 1]]);
  });

  it("rechecks existing Spotify likes when an admin starts a manual sync", async () => {
    const [album] = await db.insert(albums).values({ slug: "already-liked", title: "Already liked" }).returning();
    await db.insert(tracks).values({ albumId: album.id, trackNumber: 1, title: "Liked track", spotifyId: "liked-track" });
    const addedAt = "2026-12-01T00:00:00Z";
    await db.insert(appSettings).values({ key: "spotify_liked_tracks_sync", value: {
      lastAddedAt: "2026-12-02T00:00:00Z", lastFullSyncAt: new Date(now).toISOString(), total: 1,
    } });
    request.mockResolvedValueOnce(Response.json({ offset: 0, total: 1, next: null, items: [{
      added_at: addedAt, track: { id: "liked-track", name: "Liked track", artists: [] },
    }] }));

    const response = await syncLikedTracksRoute(new Request(`${origin}/api/admin/spotify/sync-liked-tracks`, {
      method: "POST", headers: { Origin: origin },
    }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ full: true, updated: 1 });
    expect(await db.select().from(tracks)).toMatchObject([{ spotifyLiked: true }]);
  });

  it("backfills missing metadata vectors without duplicating active jobs", async () => {
    const [missing, pending, running, complete] = await db.insert(albums).values([
      { title: "Missing", slug: "missing" },
      { title: "Pending", slug: "pending" },
      { title: "Running", slug: "running" },
      { title: "Complete", slug: "complete", metadataVec: Array<number>(384).fill(0.01) },
    ]).returning();
    await db.insert(jobs).values([
      { type: "recompute_metadata_vec", status: "pending", payload: { albumId: pending.id } },
      { type: "recompute_metadata_vec", status: "running", payload: { albumId: running.id } },
      { type: "enrich_album", status: "pending", payload: { albumId: missing.id } },
    ]);

    await Promise.all([queueMissingMetadataVectors(db), queueMissingMetadataVectors(db)]);
    const queued = await db.select({ payload: jobs.payload }).from(jobs).where(eq(jobs.type, "recompute_metadata_vec"));
    expect(queued.map(({ payload }) => payload.albumId).sort()).toEqual([missing.id, pending.id, running.id].sort());
    expect(queued).not.toContainEqual({ payload: { albumId: complete.id } });
  });

  it("checks OAuth state, consumes its cookie, and persists the connected account tokens", async () => {
    vi.stubEnv("SPOTIFY_CLIENT_ID", "albumlog-client");
    vi.stubEnv("SPOTIFY_CLIENT_SECRET", "albumlog-secret");
    vi.stubEnv("SPOTIFY_REDIRECT_URI", undefined);
    const step = await authorizeSpotify(new Request(`${origin}/api/admin/spotify/authorize`));
    expect(step.status).toBe(302);
    const destination = new URL(step.headers.get("Location")!);
    const state = destination.searchParams.get("state")!;
    expect(destination.origin).toBe("https://accounts.spotify.com");
    expect(destination.searchParams.get("scope")).toBe(spotifyScopes);
    expect(jar.set).toHaveBeenCalledWith("albumlog_spotify_state", state, expect.objectContaining({
      path: "/api/admin/spotify/callback", httpOnly: true, sameSite: "lax", secure: true, maxAge: 600,
    }));
    jar.get.mockReturnValue({ value: state });
    const callbackUrl = new URL("/api/admin/spotify/callback?code=albumlog-code", origin);
    callbackUrl.searchParams.set("state", state + "\n");
    expect((await spotifyCallback(new Request(callbackUrl))).status).toBe(400);
    expect(request).not.toHaveBeenCalled();

    callbackUrl.searchParams.set("state", state);
    admin.sessionId = "session-b";
    expect((await spotifyCallback(new Request(callbackUrl))).status).toBe(400);
    expect(request).not.toHaveBeenCalled();
    admin.sessionId = "session-a";
    request.mockResolvedValueOnce(Response.json({
      access_token: "connected", refresh_token: "offline", expires_in: 3600, scope: spotifyScopes,
    }));
    const callbacks = await Promise.all([spotifyCallback(new Request(callbackUrl)), spotifyCallback(new Request(callbackUrl))]);
    expect(callbacks.map(({ status }) => status).sort()).toEqual([303, 400]);
    const callback = callbacks.find(({ status }) => status === 303)!;
    expect((await spotifyCallback(new Request(callbackUrl))).status).toBe(400);
    expect(request).toHaveBeenCalledTimes(1);
    expect(callback.headers.get("Location")).toBe("/admin");
    expect(jar.set).toHaveBeenLastCalledWith("albumlog_spotify_state", "", expect.objectContaining({ maxAge: 0 }));
    expect(await db.select().from(appSettings).where(eq(appSettings.key, "spotify_tokens"))).toMatchObject([{
      value: { accessToken: "connected", refreshToken: "offline", scope: spotifyScopes },
    }]);
  });

  it("rejects expired OAuth state even if the callback cookie is replayed", async () => {
    vi.stubEnv("SPOTIFY_CLIENT_ID", "albumlog-client");
    vi.stubEnv("SPOTIFY_CLIENT_SECRET", "albumlog-secret");
    const authorization = await authorizeSpotify(new Request(`${origin}/api/admin/spotify/authorize`));
    const state = new URL(authorization.headers.get("Location")!).searchParams.get("state")!;
    jar.get.mockReturnValue({ value: state });
    now += 601_000;
    const callback = await spotifyCallback(new Request(`${origin}/api/admin/spotify/callback?state=${state}&code=code`));
    expect(callback.status).toBe(400);
    expect(request).not.toHaveBeenCalled();
  });

  it("recomputes metadata jobs without consuming jobs owned by the audio worker", async () => {
    const [album] = await db.insert(albums).values({ title: "Metadata job", slug: "metadata-job", notes: "Slow and warm" }).returning();
    await db.insert(jobs).values([
      { type: "recompute_metadata_vec", payload: { albumId: album.id }, runAfter: new Date(now) },
      { type: "embed_audio", payload: { albumId: album.id }, runAfter: new Date(now) },
    ]);
    await Promise.all([runCatalogJobs(db), runCatalogJobs(db)]);
    expect(await db.select().from(jobs).orderBy(asc(jobs.type))).toMatchObject([
      { type: "embed_audio", status: "pending", attempts: 0 },
      { type: "recompute_metadata_vec", status: "completed", attempts: 1 },
    ]);
    const [updated] = await db.select({ metadataVec: albums.metadataVec }).from(albums).where(eq(albums.id, album.id));
    expect(updated.metadataVec).toHaveLength(384);
  });

  it("guards library writes, preserves the album on Spotify failure, and deletes on successful removal", async () => {
    const id = "7oaL3NSaRM2b2shvafGB1w";
    const [album] = await db.insert(albums).values({ title: "Saved", slug: "saved", spotifyId: id }).returning();
    await db.insert(jobs).values({ type: "embed_audio", payload: { albumId: album.id } });
    admin.signedIn = false;
    expect((await manageLibrary(album.id, "remove")).status).toBe(401);
    admin.signedIn = true;
    expect((await manageLibrary(album.id, "remove", { Origin: "https://other.test" })).status).toBe(403);
    expect((await manageLibrary(album.id, "remove", { "Content-Type": "text/plain" })).status).toBe(415);
    expect((await manageLibrary(album.id, "invalid")).status).toBe(400);
    expect(request).not.toHaveBeenCalled();

    request.mockResolvedValueOnce(new Response(null, { status: 204 }));
    expect(await (await manageLibrary(album.id, "save")).json()).toEqual({ saved: true });
    request.mockResolvedValueOnce(new Response(null, { status: 500 }));
    expect((await manageLibrary(album.id, "remove")).status).toBe(502);
    expect(await albumRow(id)).toBeDefined();
    request.mockResolvedValueOnce(new Response(null, { status: 204 }));
    expect(await (await manageLibrary(album.id, "remove")).json()).toEqual({ deleted: true });
    expect(await albumRow(id)).toBeUndefined();
    expect(await db.$count(jobs)).toBe(0);
    expect(request.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      [`https://api.spotify.com/v1/me/albums?ids=${id}`, "PUT"],
      [`https://api.spotify.com/v1/me/albums?ids=${id}`, "DELETE"],
      [`https://api.spotify.com/v1/me/albums?ids=${id}`, "DELETE"],
    ]);
  });

  it("keeps the local album when a library removal has no valid single Spotify ID", async () => {
    const valid = "7oaL3NSaRM2b2shvafGB1w";
    for (const [index, spotifyId] of [null, valid + "," + valid, "malformed"].entries()) {
      const [album] = await db.insert(albums).values({ title: "Saved", slug: `invalid-${index}`, spotifyId }).returning();
      expect((await manageLibrary(album.id, "remove")).status).toBe(400);
      expect(await db.$count(albums, eq(albums.id, album.id))).toBe(1);
    }
    expect(request).not.toHaveBeenCalled();
  });

  it("keeps a removed album out during continued playback and imports a later replay", async () => {
    const album = makeAlbum("5jaL3NSaRM2b2shvafGB1w");
    servePlayback(album);
    await observe(current(album, 1, 90_000));
    const tracked = await albumRow(album.id);
    request.mockResolvedValueOnce(new Response(null, { status: 204 }));
    expect((await manageLibrary(tracked.id, "remove")).status).toBe(200);

    await observe(current(album, 1, 120_000));
    expect(await albumRow(album.id)).toBeUndefined();
    await observe(current(album, 1, 5_000));
    expect(await albumRow(album.id)).toMatchObject({ status: "in_progress" });
  });
});
