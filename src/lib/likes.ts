import { createHash, randomBytes } from "node:crypto";

import { and, count, eq, sql } from "drizzle-orm";
import { z } from "zod";

import { getDatabase } from "@/db";
import { albums, likes, posts } from "@/db/schema";
import { isRecordId } from "@/lib/admin-dashboard";
import { requestIp } from "@/lib/auth";
import type { Database, Transaction } from "@/lib/enrichment/catalog";
import { publicAlbum } from "@/lib/public-albums";

export const visitorCookie = "albumlog_visitor";
export const visitorMaxAge = 365 * 24 * 60 * 60;
const tokenPattern = /^[a-f0-9]{64}$/;
const rateLimit = 60;
const windowMs = 10 * 60_000;
const buckets = new Map<string, { count: number; expiresAt: number }>();

const targetId = z.string().refine(isRecordId, "Invalid UUID.");
export const likeTargetInput = z.union([
  z.strictObject({ albumId: targetId }),
  z.strictObject({ postId: targetId }),
]);
type LikeTarget = z.infer<typeof likeTargetInput>;

export function createVisitorToken() {
  return randomBytes(32).toString("hex");
}

export function hashVisitorToken(token: string | undefined) {
  if (!token || token.length !== 64 || !tokenPattern.test(token)) return null;
  return createHash("sha256").update(process.env.SESSION_SECRET || "albumlog:visitor:v1").update("\0").update(token).digest("hex");
}

export function readVisitorToken(request: Request) {
  const cookie = request.headers.get("cookie")?.split(";").find((part) => part.trimStart().startsWith(visitorCookie + "="));
  const token = cookie?.trim().slice(visitorCookie.length + 1);
  return token?.length === 64 && tokenPattern.test(token) ? token : undefined;
}

export function getVisitorHash(request: Request) {
  return hashVisitorToken(readVisitorToken(request));
}

export function reserveLikeToggle(headers: Headers, visitorHash: string | null, now = Date.now()) {
  for (const [key, bucket] of buckets) {
    if (bucket.expiresAt <= now) buckets.delete(key);
  }
  const keys = [`ip:${requestIp(headers)}`];
  if (visitorHash) keys.push(`visitor:${visitorHash}`);

  const reservations = [...new Set(keys.map((key) =>
    buckets.size >= 4096 && !buckets.has(key) ? "overflow" : key,
  ))].map((key) => ({
    key, bucket: buckets.get(key) ?? { count: 0, expiresAt: now + windowMs },
  }));
  const retryAfter = Math.max(0, ...reservations.map(({ bucket }) =>
    bucket.count < rateLimit ? 0 : Math.ceil((bucket.expiresAt - now) / 1000),
  ));
  if (retryAfter) return retryAfter;

  for (const { key, bucket } of reservations) {
    bucket.count++;
    buckets.set(key, bucket);
  }
  return 0;
}

function targetCondition(target: LikeTarget) {
  return "albumId" in target ? eq(likes.albumId, target.albumId) : eq(likes.postId, target.postId);
}

export async function readLikeState(db: Database | Transaction, target: LikeTarget, visitorHash: string | null) {
  const [row] = await db.select({
    likeCount: count(),
    visitorLiked: visitorHash
      ? sql<boolean>`coalesce(bool_or(${likes.visitorHash} = ${visitorHash}), false)`
      : sql<boolean>`false`,
  }).from(likes).where(targetCondition(target));
  return row;
}

export async function isVisibleLikeTarget(tx: Transaction, target: LikeTarget, lock = false) {
  const query = "albumId" in target
    ? tx.select({ id: albums.id }).from(albums).where(and(eq(albums.id, target.albumId), publicAlbum))
    : tx.select({ id: posts.id }).from(posts).where(and(eq(posts.id, target.postId), eq(posts.published, true)));
  const [visible] = await (lock ? query.for("update") : query);
  return Boolean(visible);
}

export function toggleLike(target: LikeTarget, visitorHash: string) {
  const { db } = getDatabase();
  return db.transaction(async (tx) => {
    // Serialize toggles on the target and coordinate with visibility edits and deletes.
    if (!await isVisibleLikeTarget(tx, target, true)) return null;

    const [removed] = await tx.delete(likes).where(and(
      targetCondition(target), eq(likes.visitorHash, visitorHash),
    )).returning({ id: likes.id });
    if (!removed) await tx.insert(likes).values({ ...target, visitorHash });
    return { liked: !removed, count: await tx.$count(likes, targetCondition(target)) };
  });
}
