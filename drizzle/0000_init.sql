CREATE EXTENSION IF NOT EXISTS vector;
--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS pg_trgm;
--> statement-breakpoint
CREATE TYPE "public"."album_status" AS ENUM('listen_to', 'in_progress', 'pending_review', 'reviewed');--> statement-breakpoint
CREATE TYPE "public"."discovery_provider" AS ENUM('lastfm', 'musicbrainz');--> statement-breakpoint
CREATE TYPE "public"."job_status" AS ENUM('pending', 'running', 'completed', 'failed');--> statement-breakpoint
CREATE TYPE "public"."job_type" AS ENUM('embed_audio', 'enrich_album', 'check_artist_artwork', 'recompute_metadata_vec');--> statement-breakpoint
CREATE TYPE "public"."listen_source" AS ENUM('spotify', 'manual', 'wordpress_import');--> statement-breakpoint
CREATE TYPE "public"."release_type" AS ENUM('album', 'ep', 'single', 'compilation', 'live', 'other');--> statement-breakpoint
CREATE TABLE "admin_sessions" (
	"id" text PRIMARY KEY NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "album_artists" (
	"album_id" uuid NOT NULL,
	"artist_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"role" text DEFAULT 'primary' NOT NULL,
	CONSTRAINT "album_artists_album_id_artist_id_pk" PRIMARY KEY("album_id","artist_id")
);
--> statement-breakpoint
CREATE TABLE "album_genres" (
	"album_id" uuid NOT NULL,
	"genre_id" uuid NOT NULL,
	"weight" real DEFAULT 1 NOT NULL,
	"source" text DEFAULT 'provider' NOT NULL,
	CONSTRAINT "album_genres_album_id_genre_id_pk" PRIMARY KEY("album_id","genre_id")
);
--> statement-breakpoint
CREATE TABLE "albums" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"slug" text NOT NULL,
	"title" text NOT NULL,
	"sort_title" text,
	"release_type" "release_type" DEFAULT 'album' NOT NULL,
	"status" "album_status" DEFAULT 'listen_to' NOT NULL,
	"hidden" boolean DEFAULT false NOT NULL,
	"unreleased" boolean DEFAULT false NOT NULL,
	"explicit" boolean DEFAULT false NOT NULL,
	"release_date" text,
	"release_year" integer,
	"total_tracks" integer,
	"length_ms" integer,
	"avg_track_ms" integer,
	"cover_path" text,
	"cover_url" text,
	"rating" real,
	"favorite" boolean DEFAULT false NOT NULL,
	"notes" text,
	"review_body" text,
	"listen_count" integer DEFAULT 0 NOT NULL,
	"first_listened_at" timestamp with time zone,
	"last_listened_at" timestamp with time zone,
	"spotify_id" text,
	"spotify_url" text,
	"lastfm_url" text,
	"lastfm_playcount" bigint,
	"mbid" text,
	"discogs_id" text,
	"apple_music_id" text,
	"wp_post_id" integer,
	"locked_fields" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"provider_meta" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"metadata_vec" vector(384),
	"effnet_vec" vector(1280),
	"clap_vec" vector(512),
	"mert_vec" vector(768),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "albums_slug_unique" UNIQUE("slug"),
	CONSTRAINT "albums_spotify_id_unique" UNIQUE("spotify_id"),
	CONSTRAINT "albums_wp_post_id_unique" UNIQUE("wp_post_id"),
	CONSTRAINT "albums_rating_range" CHECK ("albums"."rating" between 0 and 10)
);
--> statement-breakpoint
CREATE TABLE "app_settings" (
	"key" text PRIMARY KEY NOT NULL,
	"value" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "artists" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"spotify_id" text,
	"mbid" text,
	"lastfm_url" text,
	"image_path" text,
	"image_url" text,
	"pending_image_url" text,
	"pending_image_detected_at" timestamp with time zone,
	"locked_fields" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"wp_term_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "artists_slug_unique" UNIQUE("slug"),
	CONSTRAINT "artists_spotify_id_unique" UNIQUE("spotify_id"),
	CONSTRAINT "artists_wp_term_id_unique" UNIQUE("wp_term_id")
);
--> statement-breakpoint
CREATE TABLE "external_discovery_cache" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"source_album_id" uuid NOT NULL,
	"external_key" text NOT NULL,
	"title" text NOT NULL,
	"artist_name" text NOT NULL,
	"cover_url" text,
	"external_url" text,
	"provider" "discovery_provider" NOT NULL,
	"similarity_score" real,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"fetched_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "genres" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"color_token" text,
	"wp_term_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "genres_slug_unique" UNIQUE("slug"),
	CONSTRAINT "genres_wp_term_id_unique" UNIQUE("wp_term_id")
);
--> statement-breakpoint
CREATE TABLE "in_progress_tracks" (
	"album_id" uuid NOT NULL,
	"track_spotify_id" text NOT NULL,
	"played_ms" integer DEFAULT 0 NOT NULL,
	"duration_ms" integer NOT NULL,
	"completed" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "in_progress_tracks_album_id_track_spotify_id_pk" PRIMARY KEY("album_id","track_spotify_id")
);
--> statement-breakpoint
CREATE TABLE "jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"type" "job_type" NOT NULL,
	"status" "job_status" DEFAULT 'pending' NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"run_after" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "likes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"album_id" uuid,
	"post_id" uuid,
	"visitor_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "likes_exactly_one_target" CHECK (("likes"."album_id" IS NOT NULL) <> ("likes"."post_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "list_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"list_id" uuid NOT NULL,
	"album_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"blurb" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "listen_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"album_id" uuid NOT NULL,
	"listened_at" timestamp with time zone NOT NULL,
	"source" "listen_source" NOT NULL,
	"tracks_played" integer,
	"total_tracks" integer,
	"completion_ratio" real,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "lists" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"slug" text NOT NULL,
	"title" text NOT NULL,
	"description" text,
	"ranked" boolean DEFAULT true NOT NULL,
	"published" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "lists_slug_unique" UNIQUE("slug")
);
--> statement-breakpoint
CREATE TABLE "playback_state" (
	"singleton" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"album_id" uuid,
	"track_spotify_id" text,
	"position_ms" integer,
	"duration_ms" integer,
	"is_playing" boolean DEFAULT false NOT NULL,
	"last_polled_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "playback_state_singleton" CHECK ("playback_state"."singleton")
);
--> statement-breakpoint
CREATE TABLE "posts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"slug" text NOT NULL,
	"title" text NOT NULL,
	"excerpt" text,
	"body_md" text NOT NULL,
	"published" boolean DEFAULT false NOT NULL,
	"published_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "posts_slug_unique" UNIQUE("slug")
);
--> statement-breakpoint
CREATE TABLE "tracks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"album_id" uuid NOT NULL,
	"track_number" integer NOT NULL,
	"disc_number" integer DEFAULT 1 NOT NULL,
	"title" text NOT NULL,
	"duration_ms" integer,
	"explicit" boolean DEFAULT false NOT NULL,
	"spotify_id" text,
	"preview_url" text,
	"highlight" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "album_artists" ADD CONSTRAINT "album_artists_album_id_albums_id_fk" FOREIGN KEY ("album_id") REFERENCES "public"."albums"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "album_artists" ADD CONSTRAINT "album_artists_artist_id_artists_id_fk" FOREIGN KEY ("artist_id") REFERENCES "public"."artists"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "album_genres" ADD CONSTRAINT "album_genres_album_id_albums_id_fk" FOREIGN KEY ("album_id") REFERENCES "public"."albums"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "album_genres" ADD CONSTRAINT "album_genres_genre_id_genres_id_fk" FOREIGN KEY ("genre_id") REFERENCES "public"."genres"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_discovery_cache" ADD CONSTRAINT "external_discovery_cache_source_album_id_albums_id_fk" FOREIGN KEY ("source_album_id") REFERENCES "public"."albums"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "in_progress_tracks" ADD CONSTRAINT "in_progress_tracks_album_id_albums_id_fk" FOREIGN KEY ("album_id") REFERENCES "public"."albums"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "likes" ADD CONSTRAINT "likes_album_id_albums_id_fk" FOREIGN KEY ("album_id") REFERENCES "public"."albums"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "likes" ADD CONSTRAINT "likes_post_id_posts_id_fk" FOREIGN KEY ("post_id") REFERENCES "public"."posts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "list_items" ADD CONSTRAINT "list_items_list_id_lists_id_fk" FOREIGN KEY ("list_id") REFERENCES "public"."lists"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "list_items" ADD CONSTRAINT "list_items_album_id_albums_id_fk" FOREIGN KEY ("album_id") REFERENCES "public"."albums"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "listen_events" ADD CONSTRAINT "listen_events_album_id_albums_id_fk" FOREIGN KEY ("album_id") REFERENCES "public"."albums"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "playback_state" ADD CONSTRAINT "playback_state_album_id_albums_id_fk" FOREIGN KEY ("album_id") REFERENCES "public"."albums"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tracks" ADD CONSTRAINT "tracks_album_id_albums_id_fk" FOREIGN KEY ("album_id") REFERENCES "public"."albums"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "admin_sessions_expires_at_idx" ON "admin_sessions" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "album_artists_artist_idx" ON "album_artists" USING btree ("artist_id");--> statement-breakpoint
CREATE INDEX "album_genres_genre_idx" ON "album_genres" USING btree ("genre_id");--> statement-breakpoint
CREATE INDEX "albums_title_trgm_idx" ON "albums" USING gin ("title" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX "albums_status_idx" ON "albums" USING btree ("status");--> statement-breakpoint
CREATE INDEX "albums_hidden_idx" ON "albums" USING btree ("hidden");--> statement-breakpoint
CREATE INDEX "artists_name_trgm_idx" ON "artists" USING gin ("name" gin_trgm_ops);--> statement-breakpoint
CREATE UNIQUE INDEX "external_discovery_cache_entry_idx" ON "external_discovery_cache" USING btree ("source_album_id","provider","external_key");--> statement-breakpoint
CREATE INDEX "jobs_status_run_after_idx" ON "jobs" USING btree ("status","run_after");--> statement-breakpoint
CREATE UNIQUE INDEX "likes_album_visitor_idx" ON "likes" USING btree ("album_id","visitor_hash") WHERE "likes"."album_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "likes_post_visitor_idx" ON "likes" USING btree ("post_id","visitor_hash") WHERE "likes"."post_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "list_items_list_position_idx" ON "list_items" USING btree ("list_id","position");--> statement-breakpoint
CREATE INDEX "list_items_album_idx" ON "list_items" USING btree ("album_id");--> statement-breakpoint
CREATE INDEX "listen_events_album_time_idx" ON "listen_events" USING btree ("album_id","listened_at");--> statement-breakpoint
CREATE INDEX "listen_events_time_idx" ON "listen_events" USING btree ("listened_at");--> statement-breakpoint
CREATE INDEX "tracks_album_order_idx" ON "tracks" USING btree ("album_id","disc_number","track_number");