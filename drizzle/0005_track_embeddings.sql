ALTER TABLE "tracks" ADD COLUMN "effnet_vec" vector(1280);--> statement-breakpoint
ALTER TABLE "tracks" ADD COLUMN "clap_vec" vector(512);