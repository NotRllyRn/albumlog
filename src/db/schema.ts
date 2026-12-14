import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  real,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  vector,
} from "drizzle-orm/pg-core";

export const releaseType = pgEnum("release_type", [
  "album",
  "ep",
  "single",
  "compilation",
  "live",
  "other",
]);

export const albumStatus = pgEnum("album_status", [
  "listen_to",
  "in_progress",
  "pending_review",
  "reviewed",
]);

export const listenSource = pgEnum("listen_source", [
  "spotify",
  "manual",
  "wordpress_import",
  "vinyl",
]);

export const discoveryProvider = pgEnum("discovery_provider", [
  "lastfm",
  "musicbrainz",
]);

export const jobType = pgEnum("job_type", [
  "embed_audio",
  "enrich_album",
  "check_artist_artwork",
  "recompute_metadata_vec",
]);

export const jobStatus = pgEnum("job_status", [
  "pending",
  "running",
  "completed",
  "failed",
]);

const timestampWithTimezone = (name: string) =>
  timestamp(name, { withTimezone: true });

const createdAt = () => timestampWithTimezone("created_at").notNull().defaultNow();
const updatedAt = () => timestampWithTimezone("updated_at").notNull().defaultNow();

export const albums = pgTable(
  "albums",
  {
    id: uuid().defaultRandom().primaryKey(),
    slug: text().notNull().unique(),
    title: text().notNull(),
    sortTitle: text("sort_title"),
    releaseType: releaseType("release_type").notNull().default("album"),
    status: albumStatus().notNull().default("listen_to"),
    hidden: boolean().notNull().default(false),
    unreleased: boolean().notNull().default(false),
    explicit: boolean().notNull().default(false),
    releaseDate: text("release_date"),
    releaseYear: integer("release_year"),
    totalTracks: integer("total_tracks"),
    lengthMs: integer("length_ms"),
    avgTrackMs: integer("avg_track_ms"),
    coverPath: text("cover_path"),
    coverUrl: text("cover_url"),
    rating: integer(),
    favorite: boolean().notNull().default(false),
    notes: text(),
    reviewBody: text("review_body"),
    listenCount: integer("listen_count").notNull().default(0),
    firstListenedAt: timestampWithTimezone("first_listened_at"),
    lastListenedAt: timestampWithTimezone("last_listened_at"),
    spotifyId: text("spotify_id").unique(),
    spotifyUrl: text("spotify_url"),
    lastfmUrl: text("lastfm_url"),
    lastfmListeners: bigint("lastfm_listeners", { mode: "bigint" }),
    lastfmPlaycount: bigint("lastfm_playcount", { mode: "bigint" }),
    deezerFans: integer("deezer_fans"),
    recordLabel: text("record_label"),
    originalReleaseYear: integer("original_release_year"),
    audioFeatures: jsonb("audio_features").$type<Record<string, unknown> | null>(),
    mbid: text(),
    discogsId: text("discogs_id"),
    appleMusicId: text("apple_music_id"),
    wpPostId: integer("wp_post_id").unique(),
    lockedFields: jsonb("locked_fields").$type<Record<string, boolean>>().notNull().default({}),
    providerMeta: jsonb("provider_meta").$type<Record<string, unknown>>().notNull().default({}),
    emptyDiscoveryFetchedAt: timestampWithTimezone("empty_discovery_fetched_at"),
    metadataVec: vector("metadata_vec", { dimensions: 384 }),
    effnetVec: vector("effnet_vec", { dimensions: 1280 }),
    clapVec: vector("clap_vec", { dimensions: 512 }),
    mertVec: vector("mert_vec", { dimensions: 768 }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    index("albums_title_trgm_idx").using("gin", table.title.op("gin_trgm_ops")),
    index("albums_status_idx").on(table.status),
    index("albums_hidden_idx").on(table.hidden),
    check("albums_rating_range", sql`${table.rating} between 0 and 100`),
  ],
);

export const albumSimilarityEdges = pgTable(
  "album_similarity_edges",
  {
    sourceAlbumId: uuid("source_album_id").notNull(),
    targetAlbumId: uuid("target_album_id").notNull(),
    mode: text().notNull(),
    includeHidden: boolean("include_hidden").notNull(),
    rank: integer().notNull(),
    score: doublePrecision().notNull(),
    scores: jsonb().notNull(),
  },
  (table) => [
    primaryKey({ name: "album_similarity_edges_pk", columns: [table.mode, table.includeHidden, table.sourceAlbumId, table.rank] }),
    index("album_similarity_edges_read_idx").on(table.mode, table.includeHidden, table.rank),
  ],
);

export const albumSimilarityCoverage = pgTable("album_similarity_coverage", {
  albumId: uuid("album_id").primaryKey(),
  models: integer().notNull(),
});

export const tracks = pgTable(
  "tracks",
  {
    id: uuid().defaultRandom().primaryKey(),
    albumId: uuid("album_id").notNull().references(() => albums.id, { onDelete: "cascade" }),
    trackNumber: integer("track_number").notNull(),
    discNumber: integer("disc_number").notNull().default(1),
    position: text("position"),
    title: text().notNull(),
    durationMs: integer("duration_ms"),
    explicit: boolean().notNull().default(false),
    spotifyId: text("spotify_id"),
    previewUrl: text("preview_url"),
    deezerRank: integer("deezer_rank"),
    lastfmListeners: bigint("lastfm_listeners", { mode: "bigint" }),
    lastfmPlaycount: bigint("lastfm_playcount", { mode: "bigint" }),
    bpm: real(),
    musicalKey: text("musical_key"),
    loudnessDb: real("loudness_db"),
    audioFeatures: jsonb("audio_features").$type<Record<string, unknown> | null>(),
    effnetVec: vector("effnet_vec", { dimensions: 1280 }),
    clapVec: vector("clap_vec", { dimensions: 512 }),
    highlight: boolean().notNull().default(false),
    spotifyLiked: boolean("spotify_liked").notNull().default(false),
    createdAt: createdAt(),
  },
  (table) => [
    index("tracks_album_order_idx").on(table.albumId, table.discNumber, table.trackNumber),
  ],
);

export const artists = pgTable(
  "artists",
  {
    id: uuid().defaultRandom().primaryKey(),
    slug: text().notNull().unique(),
    name: text().notNull(),
    spotifyId: text("spotify_id").unique(),
    mbid: text(),
    lastfmUrl: text("lastfm_url"),
    imagePath: text("image_path"),
    imageUrl: text("image_url"),
    pendingImageUrl: text("pending_image_url"),
    pendingImageDetectedAt: timestampWithTimezone("pending_image_detected_at"),
    lockedFields: jsonb("locked_fields").$type<Record<string, boolean>>().notNull().default({}),
    wpTermId: integer("wp_term_id").unique(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    index("artists_name_trgm_idx").using("gin", table.name.op("gin_trgm_ops")),
  ],
);

export const genres = pgTable("genres", {
  id: uuid().defaultRandom().primaryKey(),
  slug: text().notNull().unique(),
  name: text().notNull(),
  colorToken: text("color_token"),
  wpTermId: integer("wp_term_id").unique(),
  createdAt: createdAt(),
});

export const albumArtists = pgTable(
  "album_artists",
  {
    albumId: uuid("album_id").notNull().references(() => albums.id, { onDelete: "cascade" }),
    artistId: uuid("artist_id").notNull().references(() => artists.id, { onDelete: "cascade" }),
    position: integer().notNull(),
    role: text().notNull().default("primary"),
  },
  (table) => [
    primaryKey({ columns: [table.albumId, table.artistId] }),
    index("album_artists_artist_idx").on(table.artistId),
  ],
);

export const albumGenres = pgTable(
  "album_genres",
  {
    albumId: uuid("album_id").notNull().references(() => albums.id, { onDelete: "cascade" }),
    genreId: uuid("genre_id").notNull().references(() => genres.id, { onDelete: "cascade" }),
    weight: real().notNull().default(1),
    source: text().notNull().default("provider"),
  },
  (table) => [
    primaryKey({ columns: [table.albumId, table.genreId] }),
    index("album_genres_genre_idx").on(table.genreId),
  ],
);

export const listenEvents = pgTable(
  "listen_events",
  {
    id: uuid().defaultRandom().primaryKey(),
    albumId: uuid("album_id").notNull().references(() => albums.id, { onDelete: "cascade" }),
    listenedAt: timestampWithTimezone("listened_at").notNull(),
    source: listenSource().notNull(),
    tracksPlayed: integer("tracks_played"),
    totalTracks: integer("total_tracks"),
    completionRatio: real("completion_ratio"),
    createdAt: createdAt(),
  },
  (table) => [
    index("listen_events_album_time_idx").on(table.albumId, table.listenedAt),
    index("listen_events_time_idx").on(table.listenedAt),
  ],
);

export const playbackState = pgTable(
  "playback_state",
  {
    singleton: boolean().default(true).primaryKey(),
    albumId: uuid("album_id").references(() => albums.id, { onDelete: "set null" }),
    trackSpotifyId: text("track_spotify_id"),
    positionMs: integer("position_ms"),
    durationMs: integer("duration_ms"),
    isPlaying: boolean("is_playing").notNull().default(false),
    lastPolledAt: timestampWithTimezone("last_polled_at"),
    updatedAt: updatedAt(),
  },
  (table) => [check("playback_state_singleton", sql`${table.singleton}`)],
);

export const appSettings = pgTable("app_settings", {
  key: text().primaryKey(),
  value: jsonb().$type<unknown>().notNull(),
  updatedAt: updatedAt(),
});

export const inProgressTracks = pgTable(
  "in_progress_tracks",
  {
    albumId: uuid("album_id").notNull().references(() => albums.id, { onDelete: "cascade" }),
    trackSpotifyId: text("track_spotify_id").notNull(),
    playedMs: integer("played_ms").notNull().default(0),
    durationMs: integer("duration_ms").notNull(),
    editionTotalTracks: integer("edition_total_tracks"),
    completed: boolean().notNull().default(false),
    updatedAt: updatedAt(),
  },
  (table) => [primaryKey({ columns: [table.albumId, table.trackSpotifyId] })],
);

export const lists = pgTable("lists", {
  id: uuid().defaultRandom().primaryKey(),
  slug: text().notNull().unique(),
  title: text().notNull(),
  description: text(),
  ranked: boolean().notNull().default(true),
  published: boolean().notNull().default(true),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const listItems = pgTable(
  "list_items",
  {
    id: uuid().defaultRandom().primaryKey(),
    listId: uuid("list_id").notNull().references(() => lists.id, { onDelete: "cascade" }),
    albumId: uuid("album_id").notNull().references(() => albums.id, { onDelete: "cascade" }),
    position: integer().notNull(),
    blurb: text(),
    createdAt: createdAt(),
  },
  (table) => [
    index("list_items_list_position_idx").on(table.listId, table.position),
    index("list_items_album_idx").on(table.albumId),
  ],
);

export const posts = pgTable("posts", {
  id: uuid().defaultRandom().primaryKey(),
  slug: text().notNull().unique(),
  title: text().notNull(),
  excerpt: text(),
  bodyMd: text("body_md").notNull(),
  published: boolean().notNull().default(false),
  publishedAt: timestampWithTimezone("published_at"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const likes = pgTable(
  "likes",
  {
    id: uuid().defaultRandom().primaryKey(),
    albumId: uuid("album_id").references(() => albums.id, { onDelete: "cascade" }),
    postId: uuid("post_id").references(() => posts.id, { onDelete: "cascade" }),
    visitorHash: text("visitor_hash").notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    check(
      "likes_exactly_one_target",
      sql`(${table.albumId} IS NOT NULL) <> (${table.postId} IS NOT NULL)`,
    ),
    uniqueIndex("likes_album_visitor_idx")
      .on(table.albumId, table.visitorHash)
      .where(sql`${table.albumId} IS NOT NULL`),
    uniqueIndex("likes_post_visitor_idx")
      .on(table.postId, table.visitorHash)
      .where(sql`${table.postId} IS NOT NULL`),
  ],
);

export const externalDiscoveryCache = pgTable(
  "external_discovery_cache",
  {
    id: uuid().defaultRandom().primaryKey(),
    sourceAlbumId: uuid("source_album_id").notNull().references(() => albums.id, { onDelete: "cascade" }),
    externalKey: text("external_key").notNull(),
    title: text().notNull(),
    artistName: text("artist_name").notNull(),
    coverUrl: text("cover_url"),
    externalUrl: text("external_url"),
    provider: discoveryProvider().notNull(),
    similarityScore: real("similarity_score"),
    metadata: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    fetchedAt: timestampWithTimezone("fetched_at").notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("external_discovery_cache_entry_idx").on(
      table.sourceAlbumId,
      table.provider,
      table.externalKey,
    ),
  ],
);

export const jobs = pgTable(
  "jobs",
  {
    id: uuid().defaultRandom().primaryKey(),
    type: jobType().notNull(),
    status: jobStatus().notNull().default("pending"),
    payload: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    attempts: integer().notNull().default(0),
    lastError: text("last_error"),
    runAfter: timestampWithTimezone("run_after").notNull().defaultNow(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [index("jobs_status_run_after_idx").on(table.status, table.runAfter)],
);

export const adminSessions = pgTable(
  "admin_sessions",
  {
    id: text().primaryKey(),
    expiresAt: timestampWithTimezone("expires_at").notNull(),
    createdAt: createdAt(),
  },
  (table) => [index("admin_sessions_expires_at_idx").on(table.expiresAt)],
);
