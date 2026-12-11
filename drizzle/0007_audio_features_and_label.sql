ALTER TABLE "albums" ADD COLUMN IF NOT EXISTS "record_label" text;--> statement-breakpoint
ALTER TABLE "albums" ADD COLUMN IF NOT EXISTS "original_release_year" integer;--> statement-breakpoint
ALTER TABLE "albums" ADD COLUMN IF NOT EXISTS "audio_features" jsonb;--> statement-breakpoint
ALTER TABLE "tracks" ADD COLUMN IF NOT EXISTS "bpm" real;--> statement-breakpoint
ALTER TABLE "tracks" ADD COLUMN IF NOT EXISTS "musical_key" text;--> statement-breakpoint
ALTER TABLE "tracks" ADD COLUMN IF NOT EXISTS "loudness_db" real;--> statement-breakpoint
ALTER TABLE "tracks" ADD COLUMN IF NOT EXISTS "audio_features" jsonb;
