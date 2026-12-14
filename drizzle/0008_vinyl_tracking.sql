ALTER TYPE "public"."listen_source" ADD VALUE IF NOT EXISTS 'vinyl';--> statement-breakpoint
ALTER TABLE "tracks" ADD COLUMN IF NOT EXISTS "position" text;
