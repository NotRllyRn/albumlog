import { and, eq } from "drizzle-orm";

import { getDatabase } from "@/db";
import { jobs } from "@/db/schema";
import { isRecordId } from "@/lib/admin-dashboard";
import { adminJson, requireAdminApi, requireSameOrigin } from "@/lib/auth";

export async function POST(request: Request) {
  const blocked = (await requireAdminApi()) ?? requireSameOrigin(request);
  if (blocked) return blocked;

  const body = await request.json().catch(() => ({})) as { jobId?: unknown };
  const jobId = typeof body.jobId === "string" ? body.jobId : null;
  if (jobId !== null && !isRecordId(jobId)) {
    return adminJson({ error: "Invalid job ID." }, 400);
  }

  const { db } = getDatabase();
  const now = new Date();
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

  if (retried.length > 0 && process.env.EMBEDDER_URL) {
    fetch(`${process.env.EMBEDDER_URL.replace(/\/$/, "")}/jobs/wake`, {
      method: "POST",
      signal: AbortSignal.timeout(2_000),
    }).catch(() => {});
  }

  return adminJson({ retried: retried.length });
}
