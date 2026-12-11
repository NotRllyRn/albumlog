import { eq } from "drizzle-orm";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";

import { getDatabase } from "@/db";
import { appSettings } from "@/db/schema";

export const spotifyScopes = [
  "user-read-playback-state",
  "user-read-recently-played",
  "user-library-read",
  "user-library-modify",
].join(" ");

const tokensKey = "spotify_tokens";
const accounts = "https://accounts.spotify.com";
const api = "https://api.spotify.com/v1";
const timeoutMs = 8_000;

export type SpotifyTokens = {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  scope: string;
};

export type SpotifyTokenStore = {
  read(): Promise<SpotifyTokens | null>;
  write(tokens: SpotifyTokens): Promise<void>;
};

export type SpotifyArtist = { id: string; name: string };
type SpotifyImage = { url: string };
type SpotifyArtistImages = { images?: { url?: string; width?: number }[] };

export type SpotifyTrack = {
  type: "track";
  id: string | null;
  name: string;
  duration_ms: number;
  disc_number: number;
  track_number: number;
  explicit: boolean;
  artists: SpotifyArtist[];
  is_local?: boolean;
  linked_from?: { id: string };
  preview_url?: string | null;
  external_urls?: { spotify?: string };
  uri?: string;
};

export type SpotifyAlbumSummary = {
  id: string;
  name: string;
  album_type: "album" | "single" | "compilation";
  artists: SpotifyArtist[];
  images: SpotifyImage[];
  total_tracks: number;
  release_date?: string;
  label?: string;
  uri?: string;
  external_urls?: { spotify?: string };
};

type SpotifyPage<T> = { items: T[]; next: string | null; offset: number };
type AlbumResponse = SpotifyAlbumSummary & { tracks?: SpotifyPage<SpotifyTrack> };
export type SpotifyAlbum = SpotifyAlbumSummary & { tracks: SpotifyTrack[] };
export type SpotifySavedAlbum = { album: SpotifyAlbumSummary | null; added_at: string };
const savedTrackArtists = z.array(z.object({ id: z.string().nullable(), name: z.string() }));
const savedTracksPage = z.object({
  items: z.array(z.object({
    added_at: z.iso.datetime({ offset: true }),
    track: z.object({
      id: z.string().nullable(),
      name: z.string(),
      linked_from: z.object({ id: z.string() }).optional(),
      artists: savedTrackArtists,
      album: z.object({
        id: z.string().nullish(),
        name: z.string(),
        album_type: z.enum(["album", "single", "compilation"]).nullish(),
        total_tracks: z.int().nonnegative().nullish(),
        release_date: z.string().nullish(),
        images: z.array(z.object({ url: z.string() })).nullish(),
        artists: savedTrackArtists.nullish(),
        external_urls: z.object({ spotify: z.string().optional() }).nullish(),
      }).nullish().catch(null),
    }).nullable(),
  })),
  next: z.string().nullable(),
  offset: z.int().nonnegative(),
  total: z.int().nonnegative(),
});

export type SpotifySavedTracksPage = z.infer<typeof savedTracksPage>;

const playbackArtists = z.array(z.object({ id: z.string().catch(""), name: z.string() })).catch([]);
const playbackImages = z.array(z.object({ url: z.string() })).catch([]);
const spotifyUrls = z.object({ spotify: z.string().optional() }).optional();
const playbackMilliseconds = z.int32().nonnegative();
const playbackItem = z.object({
  id: z.string().nullable(),
  name: z.string(),
  duration_ms: playbackMilliseconds,
  external_urls: spotifyUrls,
  uri: z.string().optional(),
});
const playbackTrack = playbackItem.extend({
  type: z.literal("track"),
  disc_number: z.int32().nonnegative(),
  track_number: z.int32().nonnegative(),
  explicit: z.boolean().default(false),
  artists: playbackArtists,
  is_local: z.boolean().optional(),
  linked_from: z.object({ id: z.string() }).optional(),
  preview_url: z.string().nullish(),
  album: z.object({
    id: z.string().nullish(), name: z.string(), album_type: z.enum(["album", "single", "compilation"]).nullish(),
    artists: playbackArtists, images: playbackImages, total_tracks: z.int32().nonnegative().nullish(),
    release_date: z.string().optional(), uri: z.string().optional(), external_urls: spotifyUrls,
  }),
}).refine((item) => item.is_local || (Boolean(item.album.id) && item.album.album_type != null && item.album.total_tracks != null &&
  item.disc_number > 0 && item.track_number > 0));
const playbackResponse = z.object({
  is_playing: z.boolean(),
  shuffle_state: z.boolean().optional(),
  device: z.object({ is_private_session: z.boolean().optional() }).nullish(),
  context: z.object({ type: z.string().nullish(), uri: z.string().nullish() }).nullish(),
  progress_ms: playbackMilliseconds.nullable().default(null),
  item: z.discriminatedUnion("type", [
    playbackTrack,
    playbackItem.extend({
      type: z.literal("episode"),
      images: playbackImages,
      show: z.object({ name: z.string(), publisher: z.string().optional() }).optional(),
    }),
  ]).nullable(),
});
export type SpotifyPlayback = z.infer<typeof playbackResponse>;

async function parsePlayback(response: Response): Promise<SpotifyPlayback | null> {
  const body: unknown = await response.json().catch((error: unknown) => {
    if (error instanceof SyntaxError) return null;
    throw error;
  });
  const playback = playbackResponse.safeParse(body);
  return playback.success ? playback.data : null;
}

export function spotifyCredentialsConfigured() {
  return Boolean(process.env.SPOTIFY_CLIENT_ID && process.env.SPOTIFY_CLIENT_SECRET);
}

export async function spotifyCatalogConfigured(db: ReturnType<typeof getDatabase>["db"]) {
  if (spotifyCredentialsConfigured() || process.env.SPOTIFY_ACCESS_TOKEN?.trim()) return true;
  const [row] = await db.select({ value: appSettings.value }).from(appSettings).where(eq(appSettings.key, tokensKey));
  const tokens = row?.value as SpotifyTokens | undefined;
  return Boolean(tokens?.accessToken && tokens.expiresAt > Date.now() + 30_000);
}

type TokenResponse = {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
  scope?: string;
};

export class SpotifyError extends Error {
  override readonly name = "SpotifyError";

  constructor(message: string, readonly status: number, readonly retryAt?: number) {
    super(message);
  }
}

export function isSpotifyError(error: unknown): error is SpotifyError {
  return error instanceof Error && error.name === "SpotifyError" &&
    "status" in error && typeof error.status === "number";
}

export function isSpotifyAlbumId(value: string | null | undefined): value is string {
  return typeof value === "string" && value.length === 22 && /^[A-Za-z0-9]{22}$/.test(value);
}

export function spotifyRedirectUri() {
  if (process.env.SPOTIFY_REDIRECT_URI) return process.env.SPOTIFY_REDIRECT_URI;
  if (process.env.NEXT_PUBLIC_SITE_URL) {
    return new URL("/api/admin/spotify/callback", process.env.NEXT_PUBLIC_SITE_URL).href;
  }
  throw new SpotifyError("Configure the Spotify redirect URI.", 503);
}

function spotifyCredentials() {
  const id = process.env.SPOTIFY_CLIENT_ID;
  const secret = process.env.SPOTIFY_CLIENT_SECRET;
  if (!id || !secret) throw new SpotifyError("Configure the Spotify client ID and secret.", 503);
  return { id, secret };
}

export function spotifyAuthorizeUrl(state: string) {
  const { id } = spotifyCredentials();
  const query = new URLSearchParams({
    client_id: id,
    response_type: "code",
    redirect_uri: spotifyRedirectUri(),
    state,
    scope: spotifyScopes,
  });
  return `${accounts}/authorize?${query}`;
}

function retryAfterMs(header: string | null) {
  if (header === null || !header.trim()) return 30_000;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(header);
  return Number.isNaN(date) ? 30_000 : Math.max(0, date - Date.now());
}

export class SpotifyClient {
  private tokenWork?: Promise<string>;
  private retryAt = 0;
  private appToken?: { value: string; expiresAt: number };
  private appTokenWork?: Promise<string>;

  constructor(private readonly store: SpotifyTokenStore, private readonly fetcher: typeof fetch = fetch) {}

  private async request<T>(
    url: string, init: RequestInit, parse = (response: Response) => response.json() as Promise<T | null>,
  ): Promise<T | null> {
    for (let attempt = 0; ; attempt++) {
      if (Date.now() < this.retryAt) {
        throw new SpotifyError("Spotify rate limit reached.", 429, this.retryAt);
      }

      try {
        const response = await this.fetcher(url, {
          ...init, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(timeoutMs),
        });
        if (response.status === 429) {
          const waitMs = retryAfterMs(response.headers.get("Retry-After"));
          this.retryAt = Math.max(this.retryAt, Date.now() + waitMs);
          await response.body?.cancel();
          if (attempt > 0 || waitMs > 2_000) {
            throw new SpotifyError("Spotify rate limit reached.", 429, this.retryAt);
          }
          await delay(waitMs);
          continue;
        }
        if (!response.ok) {
          await response.body?.cancel();
          throw new SpotifyError(`Spotify returned HTTP ${response.status}.`, response.status);
        }
        if (response.status === 204 || init.method === "PUT" || init.method === "DELETE") {
          await response.body?.cancel();
          return null;
        }
        return await parse(response);
      } catch (error) {
        if (isSpotifyError(error)) throw error;
        if (error instanceof Error && error.name === "TimeoutError") {
          throw new SpotifyError("Spotify request timed out.", 504);
        }
        throw new SpotifyError("Spotify request failed.", 502);
      }
    }
  }

  private async exchange(form: URLSearchParams, previous?: SpotifyTokens) {
    const { id, secret } = spotifyCredentials();
    const response = await this.request<TokenResponse>(`${accounts}/api/token`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString("base64")}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: form,
    });
    if (!response?.access_token || !(response.expires_in > 0)) {
      throw new SpotifyError("Spotify returned an invalid token response.", 502);
    }
    const tokens = {
      accessToken: response.access_token,
      refreshToken: response.refresh_token ?? previous?.refreshToken ?? "",
      expiresAt: Date.now() + response.expires_in * 1000,
      scope: response.scope ?? previous?.scope ?? "",
    };
    await this.store.write(tokens);
    return tokens.accessToken;
  }

  private async loadAccessToken(rejectedToken?: string) {
    const stored = await this.store.read();
    const tokens = stored ?? {
      accessToken: process.env.SPOTIFY_ACCESS_TOKEN?.trim() ?? "",
      refreshToken: process.env.SPOTIFY_REFRESH_TOKEN?.trim() ?? "",
      expiresAt: Date.now() + 3_600_000,
      scope: "",
    };
    if (tokens.accessToken && tokens.accessToken !== rejectedToken && tokens.expiresAt > Date.now() + 30_000) {
      if (!stored) await this.store.write(tokens);
      return tokens.accessToken;
    }
    if (!tokens.refreshToken) throw new SpotifyError("Connect Spotify from Admin to continue.", 503);
    return this.exchange(new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: tokens.refreshToken,
    }), tokens);
  }

  private async runTokenWork(work: Promise<string>) {
    this.tokenWork = work;
    try {
      return await work;
    } finally {
      if (this.tokenWork === work) this.tokenWork = undefined;
    }
  }

  async connect(code: string) {
    const previous = this.tokenWork;
    await this.runTokenWork((async () => {
      await previous?.catch(() => {});
      return this.exchange(new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: spotifyRedirectUri(),
      }));
    })());
  }

  private accessToken(rejectedToken?: string) {
    return this.tokenWork ?? this.runTokenWork(this.loadAccessToken(rejectedToken));
  }

  private async renewRejectedToken(rejected: string) {
    // An ordinary request may already be reading the rejected token from storage.
    const current = await this.tokenWork;
    return current && current !== rejected ? current : this.accessToken(rejected);
  }

  private async appAccessToken() {
    if (this.appToken && this.appToken.expiresAt > Date.now()) return this.appToken.value;
    if (!this.appTokenWork) {
      this.appTokenWork = (async () => {
        const { id, secret } = spotifyCredentials();
        const token = await this.request<TokenResponse>(`${accounts}/api/token`, {
          method: "POST",
          headers: {
            Authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString("base64")}`,
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({ grant_type: "client_credentials" }),
        });
        if (!token?.access_token) throw new SpotifyError("Spotify returned no access token.", 502);
        this.appToken = { value: token.access_token, expiresAt: Date.now() + Math.max(0, token.expires_in - 60) * 1_000 };
        return token.access_token;
      })().finally(() => { this.appTokenWork = undefined; });
    }
    return this.appTokenWork;
  }

  private async apiRequest<T>(path: string, method = "GET", catalog = false, parse?: (response: Response) => Promise<T | null>) {
    const send = (token: string) => this.request<T>(`${api}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}` },
    }, parse);
    let useAppToken = false;
    const token = await this.accessToken().catch((error: unknown) => {
      if (!catalog || !spotifyCredentialsConfigured() || !isSpotifyError(error) ||
          (error.status !== 400 && error.status !== 503)) throw error;
      useAppToken = true;
      return this.appAccessToken();
    });
    try {
      return await send(token);
    } catch (error) {
      if (!isSpotifyError(error) || error.status !== 401) throw error;
      if (useAppToken) {
        if (this.appToken?.value === token) this.appToken = undefined;
        return send(await this.appAccessToken());
      }
      return send(await this.renewRejectedToken(token));
    }
  }

  getArtist(spotifyId: string) {
    return this.apiRequest<SpotifyArtistImages>(`/artists/${encodeURIComponent(spotifyId)}`, "GET", true);
  }

  async searchArtists(name: string) {
    const query = new URLSearchParams({ q: name, type: "artist", limit: "10" });
    const result = await this.apiRequest<{ artists?: SpotifyPage<SpotifyArtist & SpotifyArtistImages> }>(
      `/search?${query}`, "GET", true,
    );
    return Array.isArray(result?.artists?.items) ? result.artists.items : [];
  }

  getCurrentlyPlaying() {
    return this.apiRequest("/me/player?additional_types=track,episode", "GET", false, parsePlayback);
  }

  async getAlbum(spotifyId: string): Promise<SpotifyAlbum> {
    const path = `/albums/${encodeURIComponent(spotifyId)}`;
    const album = await this.apiRequest<AlbumResponse>(path, "GET", true);
    if (!album) throw new SpotifyError("Spotify album is unavailable.", 502);
    let page = album.tracks ?? await this.apiRequest<SpotifyPage<SpotifyTrack>>(`${path}/tracks?limit=50`, "GET", true);
    const tracks: SpotifyTrack[] = [];
    let offset = 0;
    while (page) {
      const pageOffset = page.offset ?? (page.next ? -1 : offset);
      const nextOffset = pageOffset + page.items.length;
      if (pageOffset !== offset || (page.next && nextOffset <= offset)) {
        throw new SpotifyError("Spotify returned an invalid album tracks offset. Retry the request.", 502);
      }
      tracks.push(...page.items);
      if (!page.next) break;
      offset = nextOffset;
      page = await this.apiRequest<SpotifyPage<SpotifyTrack>>(`${path}/tracks?limit=50&offset=${offset}`, "GET", true);
    }
    return { ...album, tracks };
  }

  async getSavedAlbums(limit: number, offset: number) {
    const page = await this.apiRequest<SpotifyPage<SpotifySavedAlbum>>(`/me/albums?limit=${limit}&offset=${offset}`);
    return page ?? { items: [], next: null, offset };
  }

  async getSavedTracks(limit = 50, offset = 0): Promise<SpotifySavedTracksPage> {
    const page = savedTracksPage.safeParse(await this.apiRequest(`/me/tracks?limit=${limit}&offset=${offset}`));
    if (!page.success) throw new SpotifyError("Spotify returned an invalid saved tracks page.", 502);
    return page.data;
  }

  private async updateLibrary(method: "PUT" | "DELETE", spotifyIds: string[]) {
    if (spotifyIds.length !== 1 || !isSpotifyAlbumId(spotifyIds[0])) {
      throw new SpotifyError("Expected a single valid Spotify album ID.", 400);
    }
    const [id] = spotifyIds;
    try {
      await this.apiRequest(`/me/albums?${new URLSearchParams({ ids: id })}`, method);
    } catch (error) {
      // Development Mode replaced album-specific writes with /me/library.
      if (!isSpotifyError(error) || ![403, 404, 405, 410].includes(error.status)) throw error;
      const uris = `spotify:album:${id}`;
      await this.apiRequest(`/me/library?${new URLSearchParams({ uris })}`, method);
    }
  }

  async containsSavedAlbum(spotifyId: string): Promise<boolean> {
    if (!isSpotifyAlbumId(spotifyId)) {
      throw new SpotifyError("Expected a single valid Spotify album ID.", 400);
    }
    try {
      const result = await this.apiRequest<boolean[]>(`/me/albums/contains?${new URLSearchParams({ ids: spotifyId })}`);
      return Array.isArray(result) && result[0] === true;
    } catch (error) {
      if (!isSpotifyError(error) || ![403, 404, 405, 410].includes(error.status)) throw error;
      const uris = `spotify:album:${spotifyId}`;
      const result = await this.apiRequest<boolean[]>(`/me/library/contains?${new URLSearchParams({ uris })}`);
      return Array.isArray(result) && result[0] === true;
    }
  }

  saveAlbumsToLibrary(spotifyIds: string[]) {
    return this.updateLibrary("PUT", spotifyIds);
  }

  removeAlbumsFromLibrary(spotifyIds: string[]) {
    return this.updateLibrary("DELETE", spotifyIds);
  }

  async removeSavedTracks(trackIds: string[]) {
    const unique = [...new Set(trackIds)];
    if (!unique.length || unique.some((id) => !isSpotifyAlbumId(id))) {
      throw new SpotifyError("Expected one or more valid Spotify track IDs.", 400);
    }
    for (let offset = 0; offset < unique.length; offset += 40) {
      const batch = unique.slice(offset, offset + 40);
      try {
        await this.apiRequest(`/me/tracks?${new URLSearchParams({ ids: batch.join(",") })}`, "DELETE");
      } catch (error) {
        if (!isSpotifyError(error) || ![403, 404, 405, 410].includes(error.status)) throw error;
        const uris = batch.map((id) => `spotify:track:${id}`).join(",");
        await this.apiRequest(`/me/library?${new URLSearchParams({ uris })}`, "DELETE");
      }
    }
  }
}

const spotifyGlobal = globalThis as typeof globalThis & { albumlogSpotify?: SpotifyClient };

export function getSpotifyClient() {
  if (spotifyGlobal.albumlogSpotify) return spotifyGlobal.albumlogSpotify;
  const { db } = getDatabase();
  return spotifyGlobal.albumlogSpotify = new SpotifyClient({
    async read() {
      const [row] = await db.select({ value: appSettings.value }).from(appSettings).where(eq(appSettings.key, tokensKey));
      return row ? row.value as SpotifyTokens : null;
    },
    async write(value) {
      await db.insert(appSettings).values({ key: tokensKey, value }).onConflictDoUpdate({
        target: appSettings.key,
        set: { value, updatedAt: new Date() },
      });
    },
  });
}
