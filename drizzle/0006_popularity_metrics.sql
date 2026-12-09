ALTER TABLE "albums" ADD COLUMN "lastfm_listeners" bigint;--> statement-breakpoint
ALTER TABLE "albums" ADD COLUMN "deezer_fans" integer;--> statement-breakpoint
ALTER TABLE "tracks" ADD COLUMN "deezer_rank" integer;--> statement-breakpoint
ALTER TABLE "tracks" ADD COLUMN "lastfm_listeners" bigint;--> statement-breakpoint
ALTER TABLE "tracks" ADD COLUMN "lastfm_playcount" bigint;