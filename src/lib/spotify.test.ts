import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SpotifyClient, spotifyScopes, type SpotifyTokens } from "@/lib/spotify";

const playbackPath = "https://api.spotify.com/v1/me/player?additional_types=track,episode";
const tokenPath = "https://accounts.spotify.com/api/token";
const noContent = () => new Response(null, { status: 204 });

function setup(tokens: SpotifyTokens | null = {
  accessToken: "initial", refreshToken: "refresh", expiresAt: Date.now() + 3_600_000, scope: spotifyScopes,
}) {
  const request = vi.fn<typeof fetch>();
  const store = {
    read: vi.fn(async () => tokens),
    write: vi.fn(async (next: SpotifyTokens) => { tokens = next; }),
  };
  return { request, store, spotify: new SpotifyClient(store, request) };
}

beforeEach(() => {
  vi.stubEnv("SPOTIFY_CLIENT_ID", "test-client");
  vi.stubEnv("SPOTIFY_CLIENT_SECRET", "test-secret");
  vi.stubEnv("SPOTIFY_ACCESS_TOKEN", undefined);
  vi.stubEnv("SPOTIFY_REFRESH_TOKEN", undefined);
  vi.stubEnv("SPOTIFY_REDIRECT_URI", "https://albumlog.test/api/admin/spotify/callback");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("Spotify token persistence", () => {
  it("refreshes an expired token once across concurrent calls and preserves scope and refresh token", async () => {
    const { request, store, spotify } = setup({
      accessToken: "expired", refreshToken: "keep", expiresAt: Date.now() - 1000, scope: spotifyScopes,
    });
    request.mockResolvedValueOnce(Response.json({ access_token: "fresh", expires_in: 3600 }));
    request.mockImplementation(async () => noContent());

    expect(await Promise.all([spotify.getCurrentlyPlaying(), spotify.getCurrentlyPlaying()])).toEqual([null, null]);
    expect(request.mock.calls.map(([url]) => url)).toEqual([tokenPath, playbackPath, playbackPath]);
    expect(request.mock.calls[0][1]).toMatchObject({
      method: "POST",
      headers: { Authorization: `Basic ${Buffer.from("test-client:test-secret").toString("base64")}` },
    });
    expect(String(request.mock.calls[0][1]?.body)).toBe("grant_type=refresh_token&refresh_token=keep");
    expect(request.mock.calls[1][1]?.headers).toEqual({ Authorization: "Bearer fresh" });
    expect(store.write).toHaveBeenCalledExactlyOnceWith({
      accessToken: "fresh", refreshToken: "keep", expiresAt: expect.any(Number), scope: spotifyScopes,
    });
  });

  it("bootstraps from environment and refreshes a rejected access token", async () => {
    const { request, store, spotify } = setup(null);
    vi.stubEnv("SPOTIFY_ACCESS_TOKEN", "bootstrap");
    vi.stubEnv("SPOTIFY_REFRESH_TOKEN", "bootstrap-refresh");
    request.mockResolvedValueOnce(new Response(null, { status: 401 }));
    request.mockResolvedValueOnce(Response.json({ access_token: "fresh", refresh_token: "rotated", expires_in: 3600 }));
    request.mockResolvedValueOnce(noContent());

    await expect(spotify.getCurrentlyPlaying()).resolves.toBeNull();
    expect(request.mock.calls.map(([url]) => url)).toEqual([playbackPath, tokenPath, playbackPath]);
    expect(store.write.mock.calls.map(([tokens]) => [tokens.accessToken, tokens.refreshToken])).toEqual([
      ["bootstrap", "bootstrap-refresh"], ["fresh", "rotated"],
    ]);
  });

  it("persists the tokens returned by the OAuth authorization code grant", async () => {
    const { request, store, spotify } = setup(null);
    request.mockResolvedValueOnce(Response.json({
      access_token: "connected", refresh_token: "offline", expires_in: 3600, scope: spotifyScopes,
    }));
    await spotify.connect("test-code");
    expect(request.mock.calls[0][0]).toBe(tokenPath);
    expect(Object.fromEntries(request.mock.calls[0][1]?.body as URLSearchParams)).toEqual({
      grant_type: "authorization_code", code: "test-code", redirect_uri: process.env.SPOTIFY_REDIRECT_URI,
    });
    expect(store.write).toHaveBeenCalledWith(expect.objectContaining({
      accessToken: "connected", refreshToken: "offline", scope: spotifyScopes,
    }));
  });
});

describe("Spotify requests", () => {
  const playbackTrack = {
    type: "track", id: "track", name: "Song", duration_ms: 180_000, disc_number: 1, track_number: 1,
    artists: [{ id: "artist", name: "Artist" }],
    album: { id: "album", name: "Album", album_type: "album", total_tracks: 1, images: [{ url: "https://example.test/cover" }] },
  };

  it.each([undefined, { url: "bad-array" }])("tolerates unavailable playback artists and artwork (%j)", async (invalidArray) => {
    const { request, spotify } = setup();
    request.mockResolvedValueOnce(Response.json({ is_playing: true, item: {
      ...playbackTrack, artists: invalidArray, album: { ...playbackTrack.album, images: invalidArray },
    } }));
    await expect(spotify.getCurrentlyPlaying()).resolves.toMatchObject({
      is_playing: true, progress_ms: null, item: { artists: [], album: { images: [] } },
    });
  });

  it("keeps local playback visible without Spotify album and artist IDs", async () => {
    const { request, spotify } = setup();
    request.mockResolvedValueOnce(Response.json({ is_playing: true, progress_ms: 10_000, item: {
      ...playbackTrack, is_local: true, id: null, disc_number: 0, track_number: 0,
      artists: [{ id: null, name: "Local Artist" }], album: { id: null, name: "Local Album", album_type: null },
    } }));
    await expect(spotify.getCurrentlyPlaying()).resolves.toMatchObject({
      is_playing: true, item: { is_local: true, artists: [{ name: "Local Artist" }], album: { name: "Local Album" } },
    });
  });

  it.each([
    { field: "duration", item: { ...playbackTrack, duration_ms: undefined } },
    { field: "disc number", item: { ...playbackTrack, disc_number: undefined } },
    { field: "track number", item: { ...playbackTrack, track_number: undefined } },
    { field: "track count", item: { ...playbackTrack, album: { ...playbackTrack.album, total_tracks: undefined } } },
  ])("safely ignores playback without a $field", async ({ item }) => {
    const { request, spotify } = setup();
    request.mockResolvedValueOnce(Response.json({ is_playing: true, progress_ms: 1_000, item }));
    await expect(spotify.getCurrentlyPlaying()).resolves.toBeNull();
  });

  it("ignores malformed playback JSON and out-of-range progress", async () => {
    const { request, spotify } = setup();
    request.mockResolvedValueOnce(new Response("{ broken", { status: 200 })).mockResolvedValueOnce(Response.json({
      is_playing: true, progress_ms: 2_147_483_648, item: playbackTrack,
    }));
    await expect(spotify.getCurrentlyPlaying()).resolves.toBeNull();
    await expect(spotify.getCurrentlyPlaying()).resolves.toBeNull();
  });

  it("loads the user's saved tracks with pagination and relinked IDs", async () => {
    const { request, spotify } = setup();
    const page = {
      items: [{ added_at: "2026-12-01T00:00:00Z", track: {
        id: "playable", name: "Track", linked_from: { id: "original" }, artists: [{ id: "artist", name: "Artist" }],
      } }],
      next: null, offset: 25, total: 26,
    };
    request.mockResolvedValueOnce(Response.json(page));
    await expect(spotify.getSavedTracks(25, 25)).resolves.toEqual(page);
    expect(request).toHaveBeenCalledExactlyOnceWith("https://api.spotify.com/v1/me/tracks?limit=25&offset=25",
      expect.objectContaining({ method: "GET", headers: { Authorization: "Bearer initial" } }));
  });

  it("rejects an invalid saved tracks response instead of treating it as empty", async () => {
    const { request, spotify } = setup();
    request.mockResolvedValueOnce(Response.json({ items: [], next: null, offset: 0 }));
    await expect(spotify.getSavedTracks()).rejects.toMatchObject({ status: 502 });
    expect(request.mock.calls[0][0]).toBe("https://api.spotify.com/v1/me/tracks?limit=50&offset=0");
  });

  it("keeps saved album metadata and tolerates malformed optional album details", async () => {
    const { request, spotify } = setup();
    const album = {
      id: "album", name: "Album", album_type: "album", total_tracks: 3, release_date: "2024-01",
      images: [{ url: "https://i.scdn.co/image/album" }], artists: [{ id: "artist", name: "Artist" }],
      external_urls: { spotify: "https://open.spotify.com/album/album" },
    };
    const track = { id: "track", name: "Track", artists: album.artists };
    const page = {
      items: [
        { added_at: "2026-12-01T00:00:00Z", track: { ...track, album } },
        { added_at: "2026-12-01T00:00:00Z", track: { ...track, album: { name: "Local", album_type: "" } } },
      ],
      next: null, offset: 0, total: 2,
    };
    request.mockResolvedValueOnce(Response.json(page));
    await expect(spotify.getSavedTracks()).resolves.toEqual({
      ...page, items: [page.items[0], { ...page.items[1], track: { ...track, album: null } }],
    });
  });

  it("retries a short rate limit response and accepts 204 playback", async () => {
    const { request, spotify } = setup();
    request.mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "0" } }));
    request.mockResolvedValueOnce(noContent());
    await expect(spotify.getCurrentlyPlaying()).resolves.toBeNull();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("shares longer rate limit deadlines across playback and library calls", async () => {
    const { request, spotify } = setup();
    request.mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "60" } }));
    const now = vi.spyOn(Date, "now");
    const currentTime = Date.now();
    now.mockReturnValue(currentTime);

    await expect(spotify.getCurrentlyPlaying()).rejects.toMatchObject({ status: 429, retryAt: currentTime + 60_000 });
    await expect(spotify.getSavedAlbums(50, 0)).rejects.toMatchObject({ status: 429 });
    expect(request).toHaveBeenCalledTimes(1);

    now.mockReturnValue(currentTime + 60_001);
    const saved = { items: [], next: null, offset: 0 };
    request.mockResolvedValueOnce(Response.json(saved));
    await expect(spotify.getSavedAlbums(50, 0)).resolves.toEqual(saved);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("maps timeout errors without exposing request details", async () => {
    const { request, spotify } = setup();
    request.mockRejectedValueOnce(new DOMException("timed out", "TimeoutError"));
    await expect(spotify.getCurrentlyPlaying()).rejects.toMatchObject({ status: 504 });
    expect(request.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
  });

  it("loads subsequent album track pages from the Spotify API origin", async () => {
    const { request, spotify, store } = setup(null);
    request.mockResolvedValueOnce(Response.json({ access_token: "app-token", expires_in: 3600 }));
    request.mockResolvedValueOnce(Response.json({
      id: "album", tracks: { items: [{ id: "first" }], offset: 0, next: "https://example.test/ignored" },
    }));
    request.mockResolvedValueOnce(Response.json({ items: [{ id: "second" }], offset: 1, next: null }));
    await expect(spotify.getAlbum("album")).resolves.toMatchObject({ tracks: [{ id: "first" }, { id: "second" }] });
    expect(String(request.mock.calls[0][1]?.body)).toBe("grant_type=client_credentials");
    expect(request.mock.calls[2][0]).toBe("https://api.spotify.com/v1/albums/album/tracks?limit=50&offset=1");
    expect(store.write).not.toHaveBeenCalled();
  });

  it.each([
    { items: [{ id: "first" }], offset: 0, next: "next" },
    { items: [], offset: 1, next: "next" },
  ])("rejects non-advancing album track pages (%j)", async (invalidPage) => {
    const { request, spotify } = setup();
    request.mockResolvedValueOnce(Response.json({ id: "album", tracks: { items: [{ id: "first" }], offset: 0, next: "next" } }));
    request.mockResolvedValueOnce(Response.json(invalidPage));
    await expect(spotify.getAlbum("album")).rejects.toMatchObject({ status: 502 });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("uses album PUT and DELETE and falls back to library URIs in Development Mode", async () => {
    const { request, spotify } = setup();
    request.mockResolvedValueOnce(noContent());
    request.mockResolvedValueOnce(new Response(null, { status: 403 }));
    request.mockResolvedValueOnce(noContent());

    const id = "7oaL3NSaRM2b2shvafGB1w";
    await spotify.saveAlbumsToLibrary([id]);
    await spotify.removeAlbumsFromLibrary([id]);
    expect(request.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      [`https://api.spotify.com/v1/me/albums?ids=${id}`, "PUT"],
      [`https://api.spotify.com/v1/me/albums?ids=${id}`, "DELETE"],
      [`https://api.spotify.com/v1/me/library?uris=spotify%3Aalbum%3A${id}`, "DELETE"],
    ]);
  });

  it("checks whether an album is in the Spotify library with /me/library/contains fallback", async () => {
    const { request, spotify } = setup();
    const id = "7oaL3NSaRM2b2shvafGB1w";
    request.mockResolvedValueOnce(Response.json([true]));
    expect(await spotify.containsSavedAlbum(id)).toBe(true);
    request.mockResolvedValueOnce(new Response(null, { status: 403 }));
    request.mockResolvedValueOnce(Response.json([false]));
    expect(await spotify.containsSavedAlbum(id)).toBe(false);
    expect(request.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      [`https://api.spotify.com/v1/me/albums/contains?ids=${id}`, "GET"],
      [`https://api.spotify.com/v1/me/albums/contains?ids=${id}`, "GET"],
      [`https://api.spotify.com/v1/me/library/contains?uris=spotify%3Aalbum%3A${id}`, "GET"],
    ]);
  });

  it("removes saved tracks with /me/library fallback and validates IDs", async () => {
    const { request, spotify } = setup();
    const first = "7oaL3NSaRM2b2shvafGB1w";
    const second = "6NwBQIHvjESzdQhKqXY9Ke";
    request.mockResolvedValueOnce(noContent());
    request.mockResolvedValueOnce(new Response(null, { status: 403 }));
    request.mockResolvedValueOnce(noContent());

    await spotify.removeSavedTracks([first, second, first]);
    await spotify.removeSavedTracks([first]);
    await expect(spotify.removeSavedTracks([])).rejects.toMatchObject({ status: 400 });
    await expect(spotify.removeSavedTracks(["not-an-id"])).rejects.toMatchObject({ status: 400 });

    expect(request.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      [`https://api.spotify.com/v1/me/tracks?ids=${first}%2C${second}`, "DELETE"],
      [`https://api.spotify.com/v1/me/tracks?ids=${first}`, "DELETE"],
      [`https://api.spotify.com/v1/me/library?uris=spotify%3Atrack%3A${first}`, "DELETE"],
    ]);
  });

  it("rejects malformed and multiple Spotify album IDs before performing any library request", async () => {
    const { request, store, spotify } = setup();
    const id = "7oaL3NSaRM2b2shvafGB1w";
    for (const ids of [[], ["short"], [id + "\n"], [id + "," + id], [id, id]]) {
      await expect(spotify.saveAlbumsToLibrary(ids)).rejects.toMatchObject({ status: 400 });
      await expect(spotify.removeAlbumsFromLibrary(ids)).rejects.toMatchObject({ status: 400 });
    }
    expect(store.read).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });
});
