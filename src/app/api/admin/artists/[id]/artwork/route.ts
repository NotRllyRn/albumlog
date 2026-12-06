import { and, eq, isNotNull, sql } from "drizzle-orm";

import { getDatabase } from "@/db";
import { artists } from "@/db/schema";
import { isRecordId } from "@/lib/admin-dashboard";
import { adminJson, readBoundedJson, requireAdminApi, requireJsonContentType, requireSameOrigin } from "@/lib/auth";
import { downloadImage } from "@/lib/enrichment/media-download";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const blocked = (await requireAdminApi()) ?? requireSameOrigin(request) ?? requireJsonContentType(request);
  if (blocked) return blocked;

  const { id } = await params;
  if (!isRecordId(id)) return adminJson({ error: "Invalid artist ID." }, 400);

  const parsed = await readBoundedJson(request);
  if (!parsed.ok) return parsed.response;

  const body = parsed.data;
  if (!body || typeof body !== "object" || !("action" in body) ||
    (body.action !== "approve" && body.action !== "reject")) {
    return adminJson({ error: "Choose approve or reject." }, 400);
  }

  const approve = body.action === "approve";
  const forced = "force" in body && body.force === true;
  const expectedUrl = "pendingImageUrl" in body && typeof body.pendingImageUrl === "string"
    ? body.pendingImageUrl : undefined;
  const { db } = getDatabase();
  const canResolve = and(
    eq(artists.id, id),
    isNotNull(artists.pendingImageUrl),
    expectedUrl === undefined ? undefined : eq(artists.pendingImageUrl, expectedUrl),
    approve && !forced ? sql`${artists.lockedFields}->'image' is distinct from 'true'::jsonb` : undefined,
  );
  const [pending] = approve ? await db.select({
    url: artists.pendingImageUrl,
    revision: sql<string>`${artists.updatedAt}::text`,
  }).from(artists).where(canResolve) : [];
  const imagePath = pending?.url ? await downloadImage(pending.url).catch(() => null) : null;
  if (pending && !imagePath) return adminJson({ error: "Artwork could not be downloaded. Try again." }, 502);
  const [artist] = !approve || pending ? await db.update(artists).set({
    ...(pending && { imageUrl: pending.url, imagePath }),
    pendingImageUrl: null,
    pendingImageDetectedAt: null,
    updatedAt: new Date(),
  }).where(and(canResolve,
    pending ? sql`${artists.updatedAt} = ${pending.revision}::timestamptz and ${artists.pendingImageUrl} = ${pending.url}` : undefined,
  )).returning({
    id: artists.id, imageUrl: artists.imageUrl, imagePath: artists.imagePath, pendingImageUrl: artists.pendingImageUrl,
  }) : [];

  if (artist) return adminJson({ artist });

  const [existing] = await db.select({
    pendingImageUrl: artists.pendingImageUrl,
    lockedFields: artists.lockedFields,
  }).from(artists).where(eq(artists.id, id));

  if (!existing) return adminJson({ error: "Artist not found." }, 404);
  if (approve && !forced && existing.lockedFields.image === true) {
    return adminJson({ error: "Current artwork is locked." }, 409);
  }

  return adminJson({ error: "The pending artwork changed. Refresh and try again." }, 409);
}
