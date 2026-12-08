import { NextResponse } from "next/server";

import { getDatabase } from "@/db";
import { adminCookieOptions, adminJson, readBoundedJson, requireJsonContentType, requireSameOrigin } from "@/lib/auth";
import {
  createVisitorToken, hashVisitorToken, isVisibleLikeTarget, likeTargetInput, readLikeState, readVisitorToken, reserveLikeToggle,
  toggleLike, visitorCookie, visitorMaxAge,
} from "@/lib/likes";

function visitorResponse(body: object, token?: string, status = 200) {
  const response = NextResponse.json(body, { status, headers: { "Cache-Control": "private, no-store" } });
  if (token) response.cookies.set(visitorCookie, token, { ...adminCookieOptions(), maxAge: visitorMaxAge });
  return response;
}

export async function GET(request: Request) {
  const previous = readVisitorToken(request);
  const fresh = previous ? undefined : createVisitorToken();
  const params = new URL(request.url).searchParams;
  const type = params.get("targetType");
  const id = params.get("targetId");
  if (type === null && id === null) return visitorResponse({ ok: true }, fresh);

  const target = likeTargetInput.safeParse(type === "album" ? { albumId: id } : type === "post" ? { postId: id } : null);
  if (!target.success) return visitorResponse({ error: "Provide a valid targetType and targetId." }, fresh, 400);

  const { db } = getDatabase();
  const state = await db.transaction(async (tx) => {
    if (!await isVisibleLikeTarget(tx, target.data)) return null;
    return readLikeState(tx, target.data, hashVisitorToken(previous));
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
  if (!state) return visitorResponse({ error: "Like target not found." }, fresh, 404);
  return visitorResponse({ liked: state.visitorLiked, count: state.likeCount }, fresh);
}

export async function POST(request: Request) {
  const blocked = requireSameOrigin(request, false, true) ?? requireJsonContentType(request);
  if (blocked) return blocked;

  const body = await readBoundedJson(request);
  if (!body.ok) return body.response;
  const parsed = likeTargetInput.safeParse(body.data);
  if (!parsed.success) return adminJson({ error: "Provide exactly one valid albumId or postId." }, 400);

  const visitorHash = hashVisitorToken(readVisitorToken(request));
  if (!visitorHash) {
    return visitorResponse({ error: "Visitor session initialized; retry request" }, createVisitorToken(), 409);
  }
  const retryAfter = reserveLikeToggle(request.headers, visitorHash);
  if (retryAfter) {
    return adminJson({ error: "Too many like requests." }, 429, { "Retry-After": String(retryAfter) });
  }

  const state = await toggleLike(parsed.data, visitorHash);
  if (!state) return adminJson({ error: "Like target not found." }, 404);

  return visitorResponse(state);
}
