ALTER TABLE "albums" DROP CONSTRAINT "albums_rating_range";--> statement-breakpoint
ALTER TABLE "albums" ALTER COLUMN "rating" SET DATA TYPE integer USING round("rating"::numeric * 10)::integer;--> statement-breakpoint
ALTER TABLE "albums" ADD CONSTRAINT "albums_rating_range" CHECK ("albums"."rating" between 0 and 100);