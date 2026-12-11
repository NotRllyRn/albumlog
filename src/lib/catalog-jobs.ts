import { and, asc, eq, inArray, isNull, lte, notExists, or, sql } from "drizzle-orm";

import { albums, jobs } from "@/db/schema";

import { isRecordId } from "./admin-dashboard";
import { AlbumNotFound, type Database } from "./enrichment/catalog";
import { enrichAlbum } from "./enrichment/pipeline";
import { queueMetadataVectorJobs, updateAlbumMetadataVector } from "./metadata-vec";
import { isSpotifyError } from "./spotify";

const catalogJobTypes = ["enrich_album", "recompute_metadata_vec"] as const;
const maxAttempts = 5;
const leaseMs = 15 * 60_000;

export async function queueMissingMetadataVectors(db: Database) {
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('albumlog:metadata-vector-backfill'))`);
    const active = tx.select({ id: jobs.id }).from(jobs).where(and(
      eq(jobs.type, "recompute_metadata_vec"),
      inArray(jobs.status, ["pending", "running"]),
      sql`${jobs.payload}->>'albumId' = ${albums.id}::text`,
    ));
    await queueMetadataVectorJobs(tx, tx.select({ id: albums.id }).from(albums)
      .where(and(isNull(albums.metadataVec), notExists(active))));
  });
}

export async function queueMissingEnrichment(db: Database): Promise<number> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('albumlog:enrichment-backfill'))`);
    const active = tx.select({ id: jobs.id }).from(jobs).where(and(
      eq(jobs.type, "enrich_album"),
      inArray(jobs.status, ["pending", "running"]),
      sql`${jobs.payload}->>'albumId' = ${albums.id}::text`,
    ));
    const missing = tx.select({ id: albums.id }).from(albums).where(and(
      eq(albums.hidden, false),
      isNull(albums.originalReleaseYear),
      isNull(albums.recordLabel),
      notExists(active),
    ));
    const result = await tx.execute(sql`
      insert into ${jobs} (type, payload)
      select 'enrich_album', jsonb_build_object('albumId', album_id)
      from (${missing}) as source (album_id)
      returning id
    `);
    return result.rows.length;
  });
}

async function claimCatalogJob(db: Database) {
  const now = new Date(Date.now());
  return db.transaction(async (tx) => {
    const [next] = await tx.select().from(jobs).where(and(
      inArray(jobs.type, catalogJobTypes),
      or(
        and(eq(jobs.status, "pending"), lte(jobs.runAfter, now)),
        and(eq(jobs.status, "running"), lte(jobs.updatedAt, new Date(now.getTime() - leaseMs))),
      ),
    )).orderBy(asc(jobs.runAfter), asc(jobs.id)).for("update", { skipLocked: true }).limit(1);
    if (!next) return;

    const [job] = await tx.update(jobs).set({
      status: "running", attempts: sql`${jobs.attempts} + 1`, updatedAt: now,
    }).where(eq(jobs.id, next.id)).returning();
    return job;
  });
}

export async function runCatalogJobs(db: Database) {
  for (let index = 0; index < 10; index++) {
    const job = await claimCatalogJob(db);
    if (!job) return;

    const claim = and(eq(jobs.id, job.id), eq(jobs.status, "running"), eq(jobs.attempts, job.attempts));
    const { albumId } = job.payload;
    try {
      if (typeof albumId !== "string" || !isRecordId(albumId)) {
        await db.update(jobs).set({ status: "failed", lastError: "Invalid album ID.", updatedAt: new Date() }).where(claim);
        continue;
      }
      if (job.type === "enrich_album") await enrichAlbum(db, albumId, { retrySpotifyFailures: true });
      else await updateAlbumMetadataVector(db, albumId);
    } catch (error) {
      if (!(error instanceof AlbumNotFound)) {
        const spotify = isSpotifyError(error) ? error : null;
        const permanent = spotify && (spotify.status === 400 || spotify.status === 404);
        const retry = !permanent && job.attempts < maxAttempts;
        const nextRun = Math.max(Date.now() + 30_000 * 2 ** (job.attempts - 1), spotify?.retryAt ?? 0);
        await db.update(jobs).set({
          status: retry ? "pending" : "failed",
          runAfter: retry ? new Date(nextRun) : job.runAfter,
          lastError: spotify?.message ?? "Catalog job failed.",
          updatedAt: new Date(),
        }).where(claim);
        continue;
      }
    }

    await db.update(jobs).set({ status: "completed", lastError: null, updatedAt: new Date() }).where(claim);
  }
}
