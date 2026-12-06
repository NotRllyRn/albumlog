CREATE TABLE "album_similarity_coverage" (
	"album_id" uuid PRIMARY KEY NOT NULL,
	"models" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "album_similarity_edges" (
	"source_album_id" uuid NOT NULL,
	"target_album_id" uuid NOT NULL,
	"mode" text NOT NULL,
	"include_hidden" boolean NOT NULL,
	"rank" integer NOT NULL,
	"score" double precision NOT NULL,
	"scores" jsonb NOT NULL,
	CONSTRAINT "album_similarity_edges_pk" PRIMARY KEY("mode","include_hidden","source_album_id","rank")
);
--> statement-breakpoint
ALTER TABLE "albums" ADD COLUMN "empty_discovery_fetched_at" timestamp with time zone;
--> statement-breakpoint
CREATE INDEX "album_similarity_edges_read_idx" ON "album_similarity_edges" USING btree ("mode","include_hidden","rank");
--> statement-breakpoint
CREATE FUNCTION "mark_album_similarity_dirty"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- One marker per album. A new revision written during a rebuild survives cleanup.
  INSERT INTO "app_settings" ("key", "value", "updated_at")
  VALUES (
    'album_similarity_dirty:' || CASE WHEN TG_OP = 'DELETE' THEN OLD.id ELSE NEW.id END::text,
    to_jsonb(gen_random_uuid()), now()
  )
  ON CONFLICT ("key") DO UPDATE SET "value" = excluded."value", "updated_at" = excluded."updated_at";
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "album_similarity_insert_delete" AFTER INSERT OR DELETE ON "albums"
FOR EACH ROW EXECUTE FUNCTION "mark_album_similarity_dirty"();
--> statement-breakpoint
CREATE TRIGGER "album_similarity_update"
AFTER UPDATE OF "status", "hidden", "metadata_vec", "effnet_vec", "clap_vec", "mert_vec" ON "albums"
FOR EACH ROW WHEN (
  (OLD."status" = 'in_progress') IS DISTINCT FROM (NEW."status" = 'in_progress')
  OR OLD."hidden" IS DISTINCT FROM NEW."hidden"
  OR OLD."metadata_vec" IS DISTINCT FROM NEW."metadata_vec"
  OR OLD."effnet_vec" IS DISTINCT FROM NEW."effnet_vec"
  OR OLD."clap_vec" IS DISTINCT FROM NEW."clap_vec"
  OR OLD."mert_vec" IS DISTINCT FROM NEW."mert_vec"
) EXECUTE FUNCTION "mark_album_similarity_dirty"();
--> statement-breakpoint
INSERT INTO "app_settings" ("key", "value")
SELECT 'album_similarity_dirty:' || "id"::text, to_jsonb(gen_random_uuid()) FROM "albums";
