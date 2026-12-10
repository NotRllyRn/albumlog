import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import { getDatabase } from "@/db";
import { albums, jobs } from "@/db/schema";
import { adminJson, requireAdminApi, requireSameOrigin } from "@/lib/auth";
import { readCmsInput } from "@/lib/cms-api";
import { wakeEmbedder } from "@/lib/embedder";

const input = z.union([
  z.strictObject({ jobId: z.guid() }),
  z.strictObject({ albumId: z.guid() }),
  z.strictObject({ all: z.literal(true) }),
]);

async function hasInput(request: Request) {
  if (request.headers.has("content-type") || Number(request.headers.get("content-length")) !== 0) return true;
  // Next.js can supply a stream even for the dashboard's bodyless POST.
  const reader = request.clone().body?.getReader();
  if (!reader) return false;
  try {
    return !(await reader.read()).done;
  } catch {
    return true;
  } finally {
    void reader.cancel().catch(() => {});
  }
}

export async function POST(request: Request) {
  const blocked = (await requireAdminApi()) ?? requireSameOrigin(request);
  if (blocked) return blocked;

  let jobId: string | undefined;
  let albumId: string | undefined;
  if (await hasInput(request)) {
    const parsed = await readCmsInput(request, input);
    if (!parsed.ok) return parsed.response;
    if ("jobId" in parsed.data) jobId = parsed.data.jobId;
    else if ("albumId" in parsed.data) albumId = parsed.data.albumId;
  }

  const { db } = getDatabase();
  const now = new Date();

  if (albumId) {
    const [album] = await db.select({ id: albums.id }).from(albums).where(eq(albums.id, albumId));
    if (!album) return adminJson({ error: "Album not found." }, 404);
    const [existing] = await db.select({ id: jobs.id, status: jobs.status }).from(jobs).where(and(
      eq(jobs.type, "embed_audio"),
      sql`${jobs.payload}->>'albumId' = ${albumId}`,
      inArray(jobs.status, ["pending", "running", "failed"]),
    )).orderBy(desc(jobs.updatedAt)).limit(1);

    if (existing && (existing.status === "pending" || existing.status === "running")) {
      wakeEmbedder();
      return adminJson({ retried: 0, queued: true, jobId: existing.id });
    }
    if (existing) {
      await db.update(jobs).set({
        status: "pending", attempts: 0, lastError: null, runAfter: now, updatedAt: now,
      }).where(eq(jobs.id, existing.id));
      wakeEmbedder();
      return adminJson({ retried: 1, queued: true, jobId: existing.id });
    }
    const [inserted] = await db.insert(jobs).values({
      type: "embed_audio", payload: { albumId },
    }).returning({ id: jobs.id });
    wakeEmbedder();
    return adminJson({ retried: 1, queued: true, jobId: inserted?.id ?? null });
  }

  const condition = jobId
    ? and(eq(jobs.id, jobId), eq(jobs.type, "embed_audio"), eq(jobs.status, "failed"))
    : and(eq(jobs.type, "embed_audio"), eq(jobs.status, "failed"));

  const retried = await db.update(jobs).set({
    status: "pending",
    attempts: 0,
    lastError: null,
    runAfter: now,
    updatedAt: now,
  }).where(condition).returning({ id: jobs.id });

  if (retried.length > 0) wakeEmbedder();

  return adminJson({ retried: retried.length });
}
