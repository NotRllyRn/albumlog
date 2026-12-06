import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";

import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";

import { albumArtists, albumGenres, albums, appSettings, artists, genres, jobs, listenEvents, releaseType, tracks } from "@/db/schema";
import type { Database, Transaction } from "@/lib/enrichment/catalog";
import { fetchRemoteImage } from "@/lib/enrichment/media-download";
import { isProviderFieldLocked } from "@/lib/field-locks";
import { imageExtension, maxImageBytes, readImage } from "@/lib/media";
import { updateAlbumMetadataVector } from "@/lib/metadata-vec";
import { refreshAlbumSimilarityGraph } from "@/lib/similarity";
import { claimSlug } from "@/lib/slug";
import type { SpotifyTokens } from "@/lib/spotify";

export class LegacyImportError extends Error {}

type ReleaseType = (typeof releaseType.enumValues)[number];
type RecordValue = Record<string, unknown>;
type AlbumValues = typeof albums.$inferInsert;
type Album = typeof albums.$inferSelect;
type TrackValues = Omit<typeof tracks.$inferInsert, "id" | "albumId" | "createdAt">;
type WordPressTerm = { id: number; slug: string; name: string; taxonomy?: string; acf?: unknown };
type WordPressMedia = { id: number; source_url?: string };
type WordPressPost = {
  id: number;
  slug: string;
  title: { rendered: string };
  content?: { rendered: string };
  date_gmt?: string | null;
  featured_media?: number;
  artist?: number[];
  genre?: number[];
  release_type?: number[];
  categories?: number[];
  tags?: number[];
  acf?: unknown;
  _embedded?: { "wp:term"?: WordPressTerm[][]; "wp:featuredmedia"?: WordPressMedia[] };
};
type WordPressCatalog = {
  artists: WordPressTerm[];
  genres: WordPressTerm[];
  releaseTypes: WordPressTerm[];
  posts: WordPressPost[];
  unreleasedCategories: Set<number>;
  unreleasedTags: Set<number>;
  media: Map<number, string>;
};
type WordPressOptions = { url: string; username?: string; appPassword?: string; fetch?: typeof fetch };

function record(value: unknown): RecordValue {
  return value && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : {};
}

function string(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function number(value: unknown) {
  const parsed = typeof value === "number" || string(value) ? Number(value) : NaN;
  return Number.isFinite(parsed) ? parsed : undefined;
}

function integer(value: unknown, min = 0) {
  const parsed = number(value);
  return parsed !== undefined && Number.isInteger(parsed) && parsed >= min && parsed <= 2_147_483_647
    ? parsed : undefined;
}

function bool(value: unknown) {
  if (value === true || value === 1 || /^(true|1|yes)$/i.test(string(value) ?? "")) return true;
  if (value === false || value === 0 || /^(false|0|no)$/i.test(string(value) ?? "")) return false;
  return undefined;
}

// WordPress uses numeric entities for typography and named entities for Latin-1 and common symbols.
const entities = new Map(Object.entries({
  amp: "&", AMP: "&", lt: "<", LT: "<", gt: ">", GT: ">", quot: '"', QUOT: '"', apos: "'",
  ndash: "–", mdash: "—", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", hellip: "…",
  Dagger: "‡", dagger: "†", bull: "•", trade: "™", euro: "€", oelig: "œ", OElig: "Œ",
}));
const latin1 = ("nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr " +
  "deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest " +
  "Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml " +
  "ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig " +
  "agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml " +
  "eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml").split(" ");
latin1.forEach((entity, index) => entities.set(entity, String.fromCodePoint(160 + index)));

function decodeEntities(value: string) {
  return value.replace(/&(#x[\da-f]+|#\d+|[a-z][\da-z]*);/gi, (entity, key: string) => {
    if (!key.startsWith("#")) return entities.get(key) ?? entity;
    const code = /^#x/i.test(key) ? Number.parseInt(key.slice(2), 16) : Number(key.slice(1));
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
      ? String.fromCodePoint(code) : "\uFFFD";
  });
}

function plainText(value: unknown) {
  const source = string(value);
  if (!source) return undefined;
  return string(decodeEntities(source
    .replace(/<!--[\s\S]*?(?:-->|$)/g, "")
    .replace(/<(script|style|template|iframe|noscript)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, "")
    .replace(/<br\b[^>]*>/gi, "\n")
    .replace(/<\/?(?:p|div|h[1-6]|blockquote|ul|ol)\b[^>]*>/gi, "\n\n")
    .replace(/<\/?li\b[^>]*>/gi, "\n")
    .replace(/<\/?[a-z][\w:-]*(?:[^<>"']|"[^"]*"|'[^']*')*>/gi, ""))
    .replace(/\u0000/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[^\S\n]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n"));
}

function dateOnly(value: unknown) {
  let source = string(value) ?? String(integer(value, 1) ?? "");
  source = source.replace(/^(\d{2})\/(\d{2})\/(\d{4})$/, "$3-$2-$1")
    .replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3")
    .replace(/^(\d{4}-\d{2}-\d{2})[T ].*$/, "$1");
  if (!/^\d{4}(?:-\d{2}(?:-\d{2})?)?$/.test(source) || source.startsWith("0000")) return undefined;
  const complete = source.length === 4 ? source + "-01-01" : source.length === 7 ? source + "-01" : source;
  const parsed = Date.parse(complete);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === complete ? source : undefined;
}

function listenDate(value: unknown) {
  const source = string(value);
  if (source && /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(source) && dateOnly(source)) {
    const iso = source.replace(" ", "T");
    const timestamp = Date.parse(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(iso) ? iso : iso + "Z");
    if (Number.isFinite(timestamp)) return new Date(timestamp);
  }
  const day = dateOnly(value);
  return day?.length === 10 ? new Date(day + "T00:00:00Z") : undefined;
}

function webUrl(value: unknown) {
  const source = string(value);
  if (!source) return undefined;
  try {
    const url = new URL(decodeEntities(source));
    if (["https:", "http:"].includes(url.protocol) && !url.username && !url.password) return url.href;
  } catch {
    // Some legacy URL fields are blank or malformed.
  }
}

function releaseKind(value: unknown): ReleaseType | undefined {
  const name = plainText(value)?.toLowerCase();
  return releaseType.enumValues.find((kind) => kind === name);
}

function embeddedTerms(post: WordPressPost) {
  return (post._embedded?.["wp:term"] ?? []).flat();
}

function taxonomyIds(post: WordPressPost, taxonomy: "artist" | "genre" | "release_type") {
  return [...new Set(post[taxonomy] ?? embeddedTerms(post).filter((term) => term.taxonomy === taxonomy).map((term) => term.id))];
}

function mediaReference(value: unknown) {
  const fields = record(value);
  return {
    id: integer(fields.id ?? fields.ID ?? value, 1),
    url: webUrl(fields.source_url ?? fields.url ?? value),
  };
}

function coverReference(post: WordPressPost) {
  const embedded = post._embedded?.["wp:featuredmedia"]?.[0];
  return { id: integer(post.featured_media, 1) ?? embedded?.id, url: webUrl(embedded?.source_url) };
}

function mediaUrl(reference: ReturnType<typeof mediaReference>, media: WordPressCatalog["media"]) {
  return reference.url ?? (reference.id === undefined ? undefined : media.get(reference.id));
}

const categoryReleaseTypes: Record<number, ReleaseType> = { 6: "album", 7: "ep", 5: "single", 98: "compilation" };

export function mapWordPressPost(post: WordPressPost, catalog: Pick<WordPressCatalog,
  "releaseTypes" | "unreleasedCategories" | "unreleasedTags" | "media">) {
  const acf = record(post.acf);
  const title = plainText(post.title?.rendered) ?? plainText(acf.spotify_title);
  if (!title) throw new LegacyImportError(`WordPress post ${post.id} has no title.`);

  const related = embeddedTerms(post);
  const kinds = taxonomyIds(post, "release_type");
  const terms = [...catalog.releaseTypes, ...related.filter((term) => term.taxonomy === "release_type")];
  const kind = kinds.flatMap((id) => {
    const term = terms.find((term) => term.id === id);
    return releaseKind(term?.slug) ?? releaseKind(term?.name) ?? [];
  })[0] ?? (post.categories ?? []).map((id) => categoryReleaseTypes[id]).find(Boolean);
  const unreleased = related.some(({ taxonomy, slug, name }) =>
    ["category", "post_tag"].includes(taxonomy ?? "") &&
    [slug, name].some((value) => plainText(value)?.toLowerCase() === "unreleased")
  ) || (post.categories ?? []).some((id) => catalog.unreleasedCategories.has(id)) ||
    (post.tags ?? []).some((id) => catalog.unreleasedTags.has(id));

  const listenedAt = listenDate(acf.music_listened_at) ?? listenDate(post.date_gmt);
  const releaseDate = dateOnly(acf.music_release_date);
  const reviewBody = plainText(post.content?.rendered)?.replace(/</g, "\\<");
  const parsedRating = number(acf.music_rating);
  const rating = parsedRating !== undefined && parsedRating >= 0 && parsedRating <= 10 ? parsedRating : undefined;
  const values = {
    wpPostId: post.id,
    slug: string(post.slug) ?? title,
    title,
    status: rating !== undefined || reviewBody ? "reviewed" : "pending_review",
    reviewBody,
    releaseType: kind,
    unreleased,
    explicit: bool(acf.music_explicit),
    rating,
    favorite: bool(acf.music_favorite),
    notes: plainText(acf.music_notes),
    totalTracks: integer(acf.music_total_tracks),
    lengthMs: integer(acf.music_length_ms),
    avgTrackMs: integer(acf.music_avg_track_ms),
    listenCount: integer(acf.listen_count) ?? (listenedAt ? 1 : undefined),
    releaseDate,
    releaseYear: releaseDate ? Number(releaseDate.slice(0, 4)) : undefined,
    firstListenedAt: listenedAt,
    lastListenedAt: listenedAt,
    spotifyId: string(acf.spotify_album_id),
    spotifyUrl: webUrl(acf.spotify_album_url),
    lastfmUrl: webUrl(acf.lastfm_url),
    mbid: string(acf.mbid),
    coverUrl: mediaUrl(coverReference(post), catalog.media),
  } satisfies AlbumValues;
  const tracklist = new Map<string, TrackValues>();
  if (Array.isArray(acf.music_tracks)) {
    for (const [index, rawTrack] of acf.music_tracks.entries()) {
      const track = record(rawTrack);
      const title = plainText(track.title);
      if (!title) continue;
      const discNumber = integer(track.disc_number, 1) ?? 1;
      const trackNumber = integer(track.track_number, 1) ?? index + 1;
      const key = `${discNumber}:${trackNumber}`;
      tracklist.set(key, {
        title, discNumber, trackNumber,
        durationMs: integer(track.duration_ms),
        explicit: bool(track.explicit),
        spotifyId: string(track.spotify_id),
        previewUrl: webUrl(track.preview_url),
        highlight: bool(track.highlight),
      });
    }
  }
  return {
    values, listenedAt, tracklist,
    artistIds: taxonomyIds(post, "artist"),
    genreIds: taxonomyIds(post, "genre"),
  };
}

export async function fetchWordPressCatalog(
  options: WordPressOptions, limit?: number, resolveMedia = true,
): Promise<WordPressCatalog> {
  let base: URL;
  try {
    base = new URL(options.url);
  } catch {
    throw new LegacyImportError("Set WORDPRESS_URL to the WordPress site URL.");
  }
  if (!["http:", "https:"].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
    throw new LegacyImportError("Set WORDPRESS_URL to a clean HTTP(S) site URL.");
  }
  if (Boolean(options.username) !== Boolean(options.appPassword)) {
    throw new LegacyImportError("Supply both WORDPRESS_USERNAME and WORDPRESS_APP_PASSWORD for authenticated requests.");
  }
  if ((options.username || options.appPassword) && base.protocol !== "https:") {
    throw new LegacyImportError("WordPress credentials require an HTTPS URL.");
  }
  const headers = new Headers({ Accept: "application/json" });
  if (options.username && options.appPassword) {
    headers.set("Authorization", `Basic ${Buffer.from(`${options.username}:${options.appPassword}`).toString("base64")}`);
  }
  const fetcher = options.fetch ?? fetch;

  async function request(endpoint: string, params: Record<string, string>) {
    const url = new URL(base);
    url.pathname = base.pathname.replace(/\/+$/, "") + "/wp-json/wp/v2/" + endpoint;
    url.search = new URLSearchParams(params).toString();
    for (let attempt = 0; ; attempt++) {
      let response: Response;
      try {
        response = await fetcher(url, { headers, signal: AbortSignal.timeout(20_000), redirect: "error" });
      } catch {
        if (attempt === 2) throw new LegacyImportError(`WordPress request for ${endpoint} failed.`);
        await delay(250 * 2 ** attempt);
        continue;
      }
      if (attempt === 2 || (![408, 429].includes(response.status) && response.status < 500)) return response;
      const retryAfter = response.headers.get("retry-after");
      const waitMs = retryAfter && !Number.isNaN(Number(retryAfter))
        ? Number(retryAfter) * 1_000 : retryAfter ? Date.parse(retryAfter) - Date.now() : NaN;
      await response.body?.cancel();
      await delay(Number.isFinite(waitMs) ? Math.max(0, Math.min(30_000, waitMs)) : 250 * 2 ** attempt);
    }
  }

  async function pageRows<T extends { id: number }>(endpoint: string, params: Record<string, string>, max?: number) {
    const rows = new Map<number, T>();
    for (let page = 1; ; page++) {
      const response = await request(endpoint, { per_page: "100", ...params, page: String(page) });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        if (response.status === 400 && page > 1 &&
          /^rest_(post|term)_invalid_page_number$/.test(String(record(body).code))) break;
        throw new LegacyImportError(`WordPress ${endpoint} page ${page} returned HTTP ${response.status}.`);
      }
      if (!Array.isArray(body) || body.some((row) => integer(record(row).id, 1) !== record(row).id)) {
        throw new LegacyImportError(`WordPress ${endpoint} page ${page} returned invalid data.`);
      }
      const previousSize = rows.size;
      for (const row of body as T[]) rows.set(row.id, row);
      const totalPages = integer(response.headers.get("x-wp-totalpages"));
      if ((max !== undefined && rows.size >= max) || body.length === 0 ||
        (totalPages !== undefined ? page >= totalPages : body.length < 100)) break;
      if (rows.size === previousSize) throw new LegacyImportError(`WordPress pagination stalled for ${endpoint}.`);
    }
    return [...rows.values()].slice(0, max);
  }

  const [artists, genres, releaseTypes, posts, categories, tags] = await Promise.all([
    pageRows<WordPressTerm>("artist", { hide_empty: "false" }),
    pageRows<WordPressTerm>("genre", { hide_empty: "false" }),
    pageRows<WordPressTerm>("release_type", { hide_empty: "false" }),
    pageRows<WordPressPost>("posts", { _embed: "1" }, limit),
    pageRows<WordPressTerm>("categories", { slug: "unreleased" }),
    pageRows<WordPressTerm>("tags", { slug: "unreleased" }),
  ]);
  const references = [...artists.map((term) => mediaReference(record(term.acf).image)), ...posts.map(coverReference)];
  const media = new Map<number, string>();
  for (const { id, url } of references) {
    if (id && url) media.set(id, url);
  }
  const missing = resolveMedia ? [...new Set(references.flatMap(({ id }) => id && !media.has(id) ? [id] : []))] : [];
  for (let offset = 0; offset < missing.length; offset += 100) {
    const include = missing.slice(offset, offset + 100).join(",");
    for (const { id, source_url } of await pageRows<WordPressMedia>("media", { include })) {
      const url = webUrl(source_url);
      if (url) media.set(id, url);
    }
  }
  return {
    artists, genres, releaseTypes, posts, media,
    unreleasedCategories: new Set(categories.map(({ id }) => id)),
    unreleasedTags: new Set(tags.map(({ id }) => id)),
  };
}

type QueuedAlbum = { values: AlbumValues & { spotifyId: string }; artists: { name: string; spotifyId?: string }[] };
type TrackerListen = { spotifyId: string; wpPostId?: number; title?: string; listenedAt: Date };
type TrackerCatalog = { queued: QueuedAlbum[]; playcounts: Map<string, bigint>; listens: TrackerListen[] };

export async function readTrackerCatalog(path: string, limit?: number): Promise<TrackerCatalog> {
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const sqlite = new DatabaseSync(path, { readOnly: true });
    try {
      const hasTable = (name: string) => sqlite.prepare("select 1 from sqlite_master where type = 'table' and name = ?").get(name);
      const queued: QueuedAlbum[] = [];
      if (hasTable("saved_library_album")) {
        const rows = sqlite.prepare(
          "select * from saved_library_album where is_posted_listened = 0 order by spotify_id limit ?",
        ).all(limit ?? -1);
        for (const row of rows) {
          const spotifyId = string(row.spotify_id);
          const title = string(row.title);
          if (!spotifyId || !title) throw new LegacyImportError("The SQLite saved library contains an album without a Spotify ID or title.");
          const credits: unknown = JSON.parse(string(row.artists_json) ?? "[]");
          if (!Array.isArray(credits)) throw new LegacyImportError("The SQLite saved library contains an invalid artist list.");
          queued.push({
            values: {
              spotifyId, title, slug: title, status: "listen_to",
              spotifyUrl: webUrl(row.spotify_url),
              releaseType: releaseKind(row.release_type) ?? releaseKind(row.album_type),
              coverUrl: webUrl(row.cover_url),
            },
            artists: credits.flatMap((credit) => {
              const fields = record(credit);
              const name = string(fields.name ?? credit);
              return name ? [{ name, spotifyId: string(fields.spotify_id ?? fields.id) }] : [];
            }),
          });
        }
      }

      const playcounts = new Map<string, bigint>();
      if (hasTable("album_metadata_cache")) {
        const columns = new Set(sqlite.prepare("pragma table_info(album_metadata_cache)").all().map(({ name }) => name));
        const column = ["lastfm_playcount", "lastfm_play_count", "playcount"].find((name) => columns.has(name));
        if (column) {
          const statement = sqlite.prepare(`select spotify_id, ${column} as count from album_metadata_cache where ${column} is not null`);
          statement.setReadBigInts(true);
          for (const row of statement.iterate()) {
            const spotifyId = string(row.spotify_id);
            const value = row.count;
            if (spotifyId && /^(?:0|[1-9]\d{0,18})$/.test(String(value))) {
              const count = BigInt(String(value));
              if (count <= 9_223_372_036_854_775_807n) playcounts.set(spotifyId, count);
            }
          }
        }
      }
      const listens: TrackerListen[] = [];
      const publishedPosts = new Set<number>();
      if (hasTable("audit_event")) {
        for (const row of sqlite.prepare(
          "select data_json, timestamp from audit_event where event_type = 'release_published'",
        ).iterate()) {
          const data = record(JSON.parse(string(row.data_json) ?? "{}"));
          const spotifyId = string(data.spotify_id);
          const listenedAt = listenDate(row.timestamp);
          if (!spotifyId || !listenedAt) continue;
          const wpPostId = integer(data.wordpress_post_id, 1);
          if (wpPostId) publishedPosts.add(wpPostId);
          listens.push({ spotifyId, wpPostId, title: plainText(data.release_title), listenedAt });
        }
      }
      if (hasTable("release_lifecycle")) {
        for (const row of sqlite.prepare(
          "select * from release_lifecycle where completed_at is not null or published_at is not null",
        ).iterate()) {
          const spotifyId = string(row.spotify_id);
          const listenedAt = listenDate(row.completed_at) ?? listenDate(row.published_at);
          const wpPostId = integer(row.wordpress_post_id, 1);
          if (!spotifyId || !listenedAt || (wpPostId && publishedPosts.has(wpPostId))) continue;
          listens.push({ spotifyId, wpPostId, title: plainText(row.title), listenedAt });
        }
      }
      return { queued, playcounts, listens };
    } finally {
      sqlite.close();
    }
  } catch (error) {
    if (error instanceof LegacyImportError) throw error;
    throw new LegacyImportError("Could not read the tracker SQLite database. Check the path and legacy schema.");
  }
}

export async function readLegacySpotifyTokens(path: string): Promise<SpotifyTokens> {
  let tokens;
  try {
    tokens = record(JSON.parse(await readFile(path, "utf8")));
  } catch {
    throw new LegacyImportError("Could not read the legacy Spotify token file.");
  }
  const accessToken = string(tokens.access_token ?? tokens.accessToken) ?? "";
  const refreshToken = string(tokens.refresh_token ?? tokens.refreshToken);
  if (!refreshToken) throw new LegacyImportError("The legacy Spotify token file has no refresh token.");
  const expiration = number(tokens.expires_at ?? tokens.expiresAt);
  return {
    accessToken, refreshToken, scope: string(tokens.scope) ?? "",
    // The tracker often saved no expiration. Let the app refresh immediately in that case.
    expiresAt: expiration === undefined ? 0 : expiration < 1e12 ? expiration * 1_000 : expiration,
  };
}

type Summary = {
  artists: number;
  genres: number;
  albumsImported: number;
  albumsUpdated: number;
  queuedImported: number;
  listenEventsSeeded: number;
  mediaDownloaded: number;
  vectorsComputed: number;
};

type ImportOptions = {
  wordpress: WordPressOptions;
  db?: Database;
  dryRun?: boolean;
  limit?: number;
  sqlitePath?: string;
  spotifyTokensPath?: string;
  skipMedia?: boolean;
  enqueueEmbed?: boolean;
  warn?: (message: string) => void;
};

function changes<T extends object>(current: T, desired: Partial<T>): Partial<T> {
  return Object.fromEntries(Object.entries(desired).filter(([key, value]) =>
    value !== undefined && !isDeepStrictEqual(current[key as keyof T], value))) as Partial<T>;
}

type ArtistValues = typeof artists.$inferInsert;

async function upsertArtist(tx: Transaction, values: ArtistValues) {
  const identity = or(values.wpTermId ? eq(artists.wpTermId, values.wpTermId) : undefined,
    values.spotifyId ? eq(artists.spotifyId, values.spotifyId) : undefined);
  return claimSlug(values.slug, "artist", async (slug) => {
    const matches = identity ? await tx.select().from(artists).where(identity).for("update") : [];
    if (matches.length > 1) throw new LegacyImportError("A legacy artist matches two existing artist IDs.");
    let current = matches[0];
    if (!current) {
      [current] = await tx.select().from(artists).where(and(
        or(eq(artists.slug, slug), values.wpTermId ? undefined : sql`lower(${artists.name}) = lower(${values.name})`),
        values.wpTermId ? isNull(artists.wpTermId) : undefined,
        values.spotifyId ? isNull(artists.spotifyId) : undefined,
      )).orderBy(desc(eq(artists.slug, slug)), artists.id).limit(1).for("update");
    }
    if (!current) {
      const [inserted] = await tx.insert(artists).values({ ...values, slug }).onConflictDoNothing().returning({ id: artists.id });
      return inserted && { id: inserted.id, changed: true, nameChanged: false };
    }

    const imageLocked = isProviderFieldLocked(current.lockedFields, "image");
    const patch = changes(current, {
      wpTermId: values.wpTermId,
      spotifyId: values.spotifyId,
      name: values.wpTermId && !current.lockedFields.name ? values.name : undefined,
      imageUrl: imageLocked ? undefined : values.imageUrl,
      imagePath: imageLocked ? undefined : values.imagePath,
    });
    const changed = Object.keys(patch).length > 0;
    if (changed) await tx.update(artists).set({ ...patch, updatedAt: new Date() }).where(eq(artists.id, current.id));
    return { id: current.id, changed, nameChanged: patch.name !== undefined };
  });
}

async function upsertGenre(tx: Transaction, term: WordPressTerm, name: string) {
  return claimSlug(term.slug || name, "genre", async (slug) => {
    const matches = await tx.select().from(genres)
      .where(or(eq(genres.wpTermId, term.id), and(eq(genres.slug, slug), isNull(genres.wpTermId))))
      .orderBy(genres.wpTermId).limit(1).for("update");
    const [current] = matches;
    if (!current) {
      const [inserted] = await tx.insert(genres).values({ slug, name, wpTermId: term.id })
        .onConflictDoNothing().returning({ id: genres.id });
      return inserted && { id: inserted.id, changed: true, nameChanged: false };
    }

    const patch = changes(current, { name, wpTermId: term.id });
    const changed = Object.keys(patch).length > 0;
    if (changed) await tx.update(genres).set(patch).where(eq(genres.id, current.id));
    return { id: current.id, changed, nameChanged: patch.name !== undefined };
  });
}

async function findAlbum(tx: Transaction, values: AlbumValues) {
  const identity = or(values.wpPostId ? eq(albums.wpPostId, values.wpPostId) : undefined,
    values.spotifyId ? eq(albums.spotifyId, values.spotifyId) : undefined);
  const matches = identity ? await tx.select().from(albums).where(identity).for("update") : [];
  if (matches.length > 1) throw new LegacyImportError(`WordPress post ${values.wpPostId} matches two existing albums.`);
  return matches[0];
}

async function claimAlbum(tx: Transaction, values: AlbumValues) {
  let matchSlug = Boolean(values.wpPostId);
  return claimSlug(values.slug, "album", async (slug) => {
    const existing = await findAlbum(tx, values);
    if (existing) return { row: existing, inserted: false };

    if (matchSlug) {
      matchSlug = false;
      const [candidate] = await tx.select().from(albums).where(and(
        eq(albums.slug, slug), isNull(albums.wpPostId), values.spotifyId ? isNull(albums.spotifyId) : undefined,
      )).for("update");
      if (candidate) return { row: candidate, inserted: false };
    }
    const [inserted] = await tx.insert(albums).values({ ...values, slug }).onConflictDoNothing().returning();
    return inserted && { row: inserted, inserted: true };
  });
}

function protectedEditorialFields(album: Album) {
  return album.status === "reviewed" || Object.values(album.lockedFields).includes(true);
}

function mergeWordPressAlbum(current: Album, values: AlbumValues) {
  const preserveEditorial = protectedEditorialFields(current);
  const patch = changes(current, {
    ...values,
    slug: undefined,
    rating: preserveEditorial || (current.rating !== null && values.rating != null &&
      Math.fround(current.rating) === Math.fround(values.rating)) ? undefined : values.rating,
    favorite: preserveEditorial ? undefined : values.favorite,
    notes: preserveEditorial ? undefined : values.notes,
    reviewBody: preserveEditorial ? undefined : values.reviewBody,
    status: preserveEditorial ? undefined : values.status,
    unreleased: preserveEditorial ? undefined : values.unreleased,
    coverUrl: isProviderFieldLocked(current.lockedFields, "coverUrl") ? undefined : values.coverUrl,
    coverPath: isProviderFieldLocked(current.lockedFields, "coverPath") ? undefined : values.coverPath,
    listenCount: Math.max(current.listenCount, values.listenCount ?? 0),
  });
  if (current.lockedFields.releaseDate || current.lockedFields.releaseYear) {
    delete patch.releaseDate;
    delete patch.releaseYear;
  }
  for (const key of Object.keys(patch) as (keyof AlbumValues)[]) {
    if (current.lockedFields[key]) delete patch[key];
  }
  return patch;
}

async function saveTracks(tx: Transaction, albumId: string, source: Map<string, TrackValues>, preserveHighlights: boolean) {
  if (source.size === 0) return false;
  const existing = new Map((await tx.select().from(tracks).where(eq(tracks.albumId, albumId)))
    .map((track) => [`${track.discNumber}:${track.trackNumber}`, track]));
  const missing: (typeof tracks.$inferInsert)[] = [];
  let changed = false;
  for (const [key, values] of source) {
    const current = existing.get(key);
    if (!current) {
      missing.push({ albumId, ...values, highlight: preserveHighlights ? undefined : values.highlight });
      continue;
    }
    if (current.highlight && (current.spotifyId && values.spotifyId
      ? current.spotifyId !== values.spotifyId : current.title !== values.title)) continue;
    const patch = changes(current, { ...values, highlight: preserveHighlights || current.highlight ? undefined : values.highlight });
    if (!Object.keys(patch).length) continue;
    await tx.update(tracks).set(patch).where(eq(tracks.id, current.id));
    changed = true;
  }
  if (missing.length) await tx.insert(tracks).values(missing);
  return changed || missing.length > 0;
}

async function fetchSameOriginWordPressImage(url: string, fetcher: typeof fetch): Promise<Buffer> {
  const response = await fetcher(url, { redirect: "error", signal: AbortSignal.timeout(20_000) });
  if (!response.ok || Number(response.headers.get("content-length")) > maxImageBytes) {
    throw new LegacyImportError("WordPress artwork response is unavailable or exceeds 8 MiB.");
  }
  const reader = response.body?.getReader();
  if (!reader) {
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > maxImageBytes) throw new LegacyImportError("WordPress artwork response exceeds 8 MiB.");
    return bytes;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const bytes = Buffer.from(value);
      total += bytes.length;
      if (total > maxImageBytes) {
        await reader.cancel();
        throw new LegacyImportError("WordPress artwork response exceeds 8 MiB.");
      }
      chunks.push(bytes);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

export async function cacheWordPressImage(url: string, wordpressOrigin: string, fetcher: typeof fetch = fetch) {
  const hash = createHash("sha256").update(url).digest("hex");
  for (const ext of [".jpg", ".png", ".webp"]) {
    const path = `wordpress-${hash}${ext}`;
    if (await readImage(path)) return { path, downloaded: false };
  }

  let bytes: Buffer;
  try {
    bytes = await fetchRemoteImage(url);
  } catch (error) {
    if (new URL(url).origin !== wordpressOrigin) throw error;
    bytes = await fetchSameOriginWordPressImage(url, fetcher);
  }
  const extension = imageExtension(bytes);
  if (!extension) throw new LegacyImportError("Unsupported WordPress artwork image.");
  const path = `wordpress-${hash}${extension}`;
  const directory = resolve(process.env.MEDIA_DIR || "./data/media");
  await mkdir(directory, { recursive: true });
  const temporary = resolve(directory, `.${path}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, bytes, { flag: "wx", mode: 0o644 });
    await rename(temporary, resolve(directory, path));
  } finally {
    await rm(temporary, { force: true });
  }
  return { path, downloaded: true };
}

async function saveArtistLinks(tx: Transaction, albumId: string, ids: string[]) {
  if (!ids.length) return false;
  const inserted = await tx.insert(albumArtists).values([...new Set(ids)].map((artistId, position) =>
    ({ albumId, artistId, position }))).onConflictDoNothing().returning({ albumId: albumArtists.albumId });
  return inserted.length > 0;
}

async function saveGenreLinks(tx: Transaction, albumId: string, ids: string[]) {
  if (!ids.length) return false;
  const inserted = await tx.insert(albumGenres).values(ids.map((genreId) =>
    ({ albumId, genreId, source: "wordpress_import" }))).onConflictDoNothing().returning({ albumId: albumGenres.albumId });
  return inserted.length > 0;
}

async function seedListen(tx: Transaction, albumId: string, listenedAt: Date) {
  // The import holds the album row lock for the check and insert.
  const [seen] = await tx.select({ id: listenEvents.id }).from(listenEvents)
    .where(and(eq(listenEvents.albumId, albumId), eq(listenEvents.source, "wordpress_import"))).limit(1);
  if (seen) return false;
  await tx.insert(listenEvents).values({ albumId, listenedAt, source: "wordpress_import" });
  return true;
}

function trackerEventId({ spotifyId, listenedAt }: TrackerListen) {
  const hash = createHash("sha256").update(`albumlog:tracker:${spotifyId}:${listenedAt.toISOString()}`).digest("hex");
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

async function importTrackerListens(
  tx: Transaction, listens: TrackerListen[], selectedSpotifyIds: Set<string> | undefined,
  selectedPostIds: Set<number>, imported: Set<string>, insertedIds: Set<string>, updatedIds: Set<string>, summary: Summary,
) {
  const trackedAlbumIds = new Set<string>();
  const bySpotifyId = new Map<string, TrackerListen[]>();
  for (const event of listens) {
    if (selectedSpotifyIds && !selectedSpotifyIds.has(event.spotifyId) &&
      (!event.wpPostId || !selectedPostIds.has(event.wpPostId))) continue;
    const group = bySpotifyId.get(event.spotifyId);
    if (group) group.push(event);
    else bySpotifyId.set(event.spotifyId, [event]);
  }
  for (const [spotifyId, events] of bySpotifyId) {
    let [row] = await tx.select().from(albums).where(eq(albums.spotifyId, spotifyId)).for("update");
    const postIds = [...new Set(events.flatMap(({ wpPostId }) => wpPostId ?? []))];
    if (!row && postIds.length) {
      [row] = await tx.select().from(albums).where(inArray(albums.wpPostId, postIds)).orderBy(albums.id).limit(1).for("update");
    }
    if (!row) {
      const title = events.find((event) => event.title)?.title;
      if (!title) continue;
      const claimed = await claimAlbum(tx, { spotifyId, title, slug: title, status: "pending_review" });
      row = claimed.row;
      if (claimed.inserted) {
        insertedIds.add(row.id);
        summary.albumsImported++;
      }
    }
    imported.add(row.id);
    trackedAlbumIds.add(row.id);
    await tx.delete(listenEvents).where(and(eq(listenEvents.albumId, row.id), eq(listenEvents.source, "wordpress_import")));
    const seeded = await tx.insert(listenEvents).values(events.map((event) => ({
      id: trackerEventId(event), albumId: row.id, listenedAt: event.listenedAt, source: "spotify" as const,
    }))).onConflictDoNothing().returning({ id: listenEvents.id });
    summary.listenEventsSeeded += seeded.length;

    const [history] = await tx.select({
      first: sql<Date>`min(${listenEvents.listenedAt})`.mapWith(listenEvents.listenedAt),
      last: sql<Date>`max(${listenEvents.listenedAt})`.mapWith(listenEvents.listenedAt),
      count: sql<number>`count(*)`.mapWith(Number),
    }).from(listenEvents).where(eq(listenEvents.albumId, row.id));
    const patch = changes(row, {
      firstListenedAt: !row.lockedFields.firstListenedAt && (!row.firstListenedAt || history.first < row.firstListenedAt)
        ? history.first : undefined,
      lastListenedAt: !row.lockedFields.lastListenedAt && (!row.lastListenedAt || history.last > row.lastListenedAt)
        ? history.last : undefined,
      listenCount: row.lockedFields.listenCount ? undefined : Math.max(row.listenCount, history.count),
      status: !protectedEditorialFields(row) && ["listen_to", "in_progress"].includes(row.status) ? "pending_review" : undefined,
    });
    if (Object.keys(patch).length) {
      await tx.update(albums).set({ ...patch, updatedAt: new Date() }).where(eq(albums.id, row.id));
      updatedIds.add(row.id);
    }
  }
  return trackedAlbumIds;
}

async function importPlaycounts(tx: Transaction, playcounts: TrackerCatalog["playcounts"], selectedIds?: Set<string>) {
  const records = [...playcounts].filter(([id]) => !selectedIds || selectedIds.has(id))
    .map(([spotify_id, count]) => ({ spotify_id, playcount: count.toString() }));
  if (!records.length) return [];
  const result = await tx.execute<{ id: string }>(sql`
    update ${albums}
    set lastfm_playcount = cached.playcount, updated_at = now()
    from jsonb_to_recordset(${JSON.stringify(records)}::jsonb) as cached(spotify_id text, playcount bigint)
    where ${albums.spotifyId} = cached.spotify_id and ${albums.lastfmPlaycount} is null
      and (${albums.lockedFields}->'lastfmPlaycount') is distinct from 'true'::jsonb
    returning ${albums.id}
  `);
  return result.rows.map(({ id }) => id);
}

async function backfill(tx: Transaction, albumIds: string[], changedInputs: Set<string>, enqueueEmbed: boolean) {
  const missing = albumIds.length ? await tx.select({ id: albums.id }).from(albums)
    .where(and(inArray(albums.id, albumIds), isNull(albums.metadataVec))) : [];
  const recalculate = new Set([...changedInputs, ...missing.map(({ id }) => id)]);
  for (const id of recalculate) await updateAlbumMetadataVector(tx, id);

  if (enqueueEmbed && albumIds.length) {
    // Import holds the same row locks as the tracker when checking for existing jobs.
    await tx.execute(sql`
      insert into ${jobs} (type, payload)
      select 'embed_audio', jsonb_build_object('albumId', ${albums.id})
      from ${albums}
      where ${inArray(albums.id, albumIds)}
        and (${albums.effnetVec} is null or ${albums.clapVec} is null or ${albums.mertVec} is null)
        and not exists (
          select 1 from ${jobs} where ${jobs.type} = 'embed_audio'
            and ${jobs.payload}->>'albumId' = ${albums.id}::text
        )
    `);
  }
  return recalculate.size;
}

export async function runLegacyImport(options: ImportOptions): Promise<Summary> {
  const { db, dryRun, limit } = options;
  if (!dryRun && !db) throw new LegacyImportError("DATABASE_URL is required for an import.");
  if (limit !== undefined && !integer(limit, 1)) throw new LegacyImportError("--limit must be a positive integer.");
  const [wordpress, tracker, tokens]: [WordPressCatalog, TrackerCatalog, SpotifyTokens | undefined] = await Promise.all([
    fetchWordPressCatalog(options.wordpress, limit, !dryRun && !options.skipMedia),
    options.sqlitePath ? readTrackerCatalog(options.sqlitePath, limit) : { queued: [], playcounts: new Map(), listens: [] },
    options.spotifyTokensPath ? readLegacySpotifyTokens(options.spotifyTokensPath) : undefined,
  ]);
  const seenSpotify = new Set<string>();
  const archive = wordpress.posts.map((post) => mapWordPressPost(post, wordpress)).filter(({ values }) => {
    if (!values.spotifyId) return true;
    if (seenSpotify.has(values.spotifyId)) return false;
    seenSpotify.add(values.spotifyId);
    return true;
  });
  const artistTerms = wordpress.artists.flatMap((term) => {
    const name = plainText(term.name);
    if (!name) return [];
    return [{ id: term.id, name, slug: term.slug || name, imageUrl: mediaUrl(mediaReference(record(term.acf).image), wordpress.media) }];
  });
  const genreTerms = wordpress.genres.flatMap((term) => {
    const name = plainText(term.name);
    return name ? [{ term, name }] : [];
  });
  const summary: Summary = {
    artists: 0, genres: 0, albumsImported: 0, albumsUpdated: 0, queuedImported: 0,
    listenEventsSeeded: 0, mediaDownloaded: 0, vectorsComputed: 0,
  };
  if (dryRun || !db) return {
    ...summary, artists: artistTerms.length, genres: genreTerms.length, albumsImported: archive.length,
    queuedImported: tracker.queued.filter(({ values }) => !seenSpotify.has(values.spotifyId)).length,
  };

  const cached = new Map<string, string>();
  if (!options.skipMedia) {
    const wordpressOrigin = new URL(options.wordpress.url).origin;
    const wordpressFetcher = options.wordpress.fetch ?? fetch;
    const urls = [...new Set([
      ...archive.map(({ values }) => values.coverUrl), ...artistTerms.map(({ imageUrl }) => imageUrl),
    ].filter((url): url is string => Boolean(url)))];
    for (let offset = 0; offset < urls.length; offset += 6) {
      await Promise.all(urls.slice(offset, offset + 6).map(async (url) => {
        try {
          const { path, downloaded } = await cacheWordPressImage(url, wordpressOrigin, wordpressFetcher);
          cached.set(url, path);
          if (downloaded) summary.mediaDownloaded++;
        } catch {
          options.warn?.(`Could not cache WordPress artwork from ${new URL(url).hostname}. Keeping its source URL.`);
        }
      }));
    }
  }

  await db.transaction(async (tx) => {
    // Serialize import runs so track positions and listen-event checks stay idempotent.
    await tx.execute(sql`select pg_advisory_xact_lock(781935501, 3)`);
    const artistIds = new Map<number, string>();
    const changedArtistIds = new Set<string>();
    const renamedArtistIds = new Set<string>();
    const renamedGenreIds = new Set<string>();
    for (const { id, name, slug, imageUrl } of artistTerms) {
      const artist = await upsertArtist(tx, {
        wpTermId: id, name, slug, imageUrl, imagePath: imageUrl ? cached.get(imageUrl) : undefined,
      });
      artistIds.set(id, artist.id);
      if (artist.changed) changedArtistIds.add(artist.id);
      if (artist.nameChanged) renamedArtistIds.add(artist.id);
    }

    const genreIds = new Map<number, string>();
    for (const { term, name } of genreTerms) {
      const genre = await upsertGenre(tx, term, name);
      genreIds.set(term.id, genre.id);
      if (genre.changed) summary.genres++;
      if (genre.nameChanged) renamedGenreIds.add(genre.id);
    }

    const linkedIds = (source: number[], ids: Map<number, string>) =>
      source.flatMap((id) => ids.get(id) ?? []);
    const imported = new Set<string>();
    const insertedIds = new Set<string>();
    const updatedIds = new Set<string>();
    const changedInputs = new Set<string>();
    const wordpressListens: { album: Album; listenedAt: Date }[] = [];
    for (const source of archive) {
      const values = {
        ...source.values,
        firstListenedAt: undefined,
        lastListenedAt: undefined,
        coverPath: source.values.coverUrl ? cached.get(source.values.coverUrl) : undefined,
      };
      const { row, inserted } = await claimAlbum(tx, values);
      imported.add(row.id);
      if (row.wpPostId && row.wpPostId !== values.wpPostId) continue;
      if (inserted) {
        summary.albumsImported++;
        insertedIds.add(row.id);
      } else {
        const patch = mergeWordPressAlbum(row, values);
        if (["releaseType", "releaseDate", "releaseYear", "notes", "reviewBody"].some((key) => Object.hasOwn(patch, key))) {
          changedInputs.add(row.id);
        }
        if (Object.keys(patch).length) {
          await tx.update(albums).set({ ...patch, updatedAt: new Date() }).where(eq(albums.id, row.id));
          updatedIds.add(row.id);
        }
      }
      const artistLinks = !row.lockedFields.artists && await saveArtistLinks(tx, row.id, linkedIds(source.artistIds, artistIds));
      const genreLinks = !row.lockedFields.genres && await saveGenreLinks(tx, row.id, linkedIds(source.genreIds, genreIds));
      const trackChanges = !row.lockedFields.tracks &&
        await saveTracks(tx, row.id, source.tracklist, !inserted && protectedEditorialFields(row));
      if (artistLinks || genreLinks) changedInputs.add(row.id);
      if (artistLinks || genreLinks || trackChanges) updatedIds.add(row.id);
      if (source.listenedAt) wordpressListens.push({ album: row, listenedAt: source.listenedAt });
    }

    for (const source of tracker.queued) {
      const { row, inserted } = await claimAlbum(tx, source.values);
      imported.add(row.id);
      if (row.status !== "listen_to") continue;
      if (inserted) {
        summary.queuedImported++;
        insertedIds.add(row.id);
      } else {
        const patch = changes(row, {
          spotifyUrl: row.spotifyUrl || row.lockedFields.spotifyUrl ? undefined : source.values.spotifyUrl,
          coverUrl: row.coverUrl || isProviderFieldLocked(row.lockedFields, "coverUrl") ? undefined : source.values.coverUrl,
        });
        if (Object.keys(patch).length) {
          await tx.update(albums).set({ ...patch, updatedAt: new Date() }).where(eq(albums.id, row.id));
          updatedIds.add(row.id);
        }
      }
      if (row.lockedFields.artists) continue;
      const ids = [];
      for (const credit of source.artists) {
        const artist = await upsertArtist(tx, { ...credit, slug: credit.name });
        ids.push(artist.id);
        if (artist.changed) changedArtistIds.add(artist.id);
      }
      if (await saveArtistLinks(tx, row.id, ids)) {
        updatedIds.add(row.id);
        changedInputs.add(row.id);
      }
    }

    const selectedSpotifyIds = limit === undefined ? undefined : new Set([
      ...seenSpotify, ...tracker.queued.map(({ values }) => values.spotifyId),
    ]);
    const trackedAlbumIds = await importTrackerListens(tx, tracker.listens, selectedSpotifyIds,
      new Set(archive.map(({ values }) => values.wpPostId)), imported, insertedIds, updatedIds, summary);
    for (const { album, listenedAt } of wordpressListens) {
      if (trackedAlbumIds.has(album.id)) continue;
      if (await seedListen(tx, album.id, listenedAt)) summary.listenEventsSeeded++;
      const patch = changes(album, {
        firstListenedAt: !album.lockedFields.firstListenedAt && (!album.firstListenedAt || listenedAt < album.firstListenedAt)
          ? listenedAt : undefined,
        lastListenedAt: !album.lockedFields.lastListenedAt && (!album.lastListenedAt || listenedAt > album.lastListenedAt)
          ? listenedAt : undefined,
      });
      if (Object.keys(patch).length) {
        await tx.update(albums).set({ ...patch, updatedAt: new Date() }).where(eq(albums.id, album.id));
        updatedIds.add(album.id);
      }
    }
    for (const { id } of renamedArtistIds.size ? await tx.select({ id: albumArtists.albumId }).from(albumArtists)
      .where(inArray(albumArtists.artistId, [...renamedArtistIds])) : []) changedInputs.add(id);
    for (const { id } of renamedGenreIds.size ? await tx.select({ id: albumGenres.albumId }).from(albumGenres)
      .where(inArray(albumGenres.genreId, [...renamedGenreIds])) : []) changedInputs.add(id);

    const changedPlaycounts = await importPlaycounts(tx, tracker.playcounts, selectedSpotifyIds);
    for (const id of changedPlaycounts) updatedIds.add(id);
    summary.artists = changedArtistIds.size;
    summary.albumsUpdated = [...updatedIds].filter((id) => !insertedIds.has(id)).length;

    if (tokens) {
      await tx.insert(appSettings).values({ key: "spotify_tokens", value: tokens }).onConflictDoUpdate({
        target: appSettings.key,
        set: { value: tokens, updatedAt: new Date() },
        setWhere: sql`${appSettings.value} in ('null'::jsonb, '{}'::jsonb)`,
      });
    }

    summary.vectorsComputed = await backfill(tx, [...imported], changedInputs, options.enqueueEmbed ?? false);
  });

  await refreshAlbumSimilarityGraph(db);
  return summary;
}
