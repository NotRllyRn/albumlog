import { and, eq } from "drizzle-orm";
import { z } from "zod";

import { getDatabase } from "@/db";
import { jobs } from "@/db/schema";
import { adminJson, requireAdminApi, requireSameOrigin } from "@/lib/auth";
import { readCmsInput } from "@/lib/cms-api";

const input = z.union([
  z.strictObject({ jobId: z.guid() }),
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
  if (await hasInput(request)) {
    const parsed = await readCmsInput(request, input);
    if (!parsed.ok) return parsed.response;
    if ("jobId" in parsed.data) jobId = parsed.data.jobId;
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
