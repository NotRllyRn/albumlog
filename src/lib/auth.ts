import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { promisify } from "node:util";

import { and, eq, gt, lte } from "drizzle-orm";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { cache } from "react";

import { getDatabase } from "@/db";
import { adminSessions } from "@/db/schema";
import { adminLoginPath, adminPathHeader } from "@/lib/admin-path";

const scryptAsync = promisify(scrypt);
const sessionCookie = "albumlog_admin_session";
const sessionLifetime = 30 * 24 * 60 * 60 * 1000;
const tokenPattern = /^[a-f0-9]{64}$/;
const attemptLimit = 10;
const attemptWindow = 15 * 60 * 1000;
const attemptsByIp = new Map<string, { count: number; expiresAt: number }>();

export const maxPasswordBytes = 1024;
export const maxJsonBodyBytes = 4096;

function sha256(value: string) {
  return createHash("sha256").update(value).digest();
}

function configuredHash() {
  const raw = process.env.ADMIN_PASSWORD_HASH;
  if (!raw) return null;
  // Prefer colon delimiter (survives Next.js and Compose .env parsing without $ expansion).
  return (
    raw.match(/^scrypt:([^:]{1,256}):([\da-f]{64}|[\da-f]{128})$/i) ??
    raw.match(/^scrypt\$([^$]{1,256})\$([\da-f]{64}|[\da-f]{128})$/i)
  );
}

export async function verifyAdminPassword(password: string): Promise<boolean> {
  if (!password || Buffer.byteLength(password) > maxPasswordBytes) return false;

  if (process.env.ADMIN_PASSWORD_HASH) {
    const hash = configuredHash();
    if (!hash) return false;

    const [, salt, hex] = hash;
    const expected = Buffer.from(hex, "hex");
    const actual = await scryptAsync(password, salt, expected.length) as Buffer;
    return timingSafeEqual(actual, expected);
  }

  const expected = process.env.ADMIN_PASSWORD;
  return Boolean(expected && timingSafeEqual(sha256(password), sha256(expected)));
}

export function adminCookieOptions() {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    path: "/",
    secure: process.env.COOKIE_SECURE !== "false" &&
      (process.env.NODE_ENV === "production" || !!process.env.NEXT_PUBLIC_SITE_URL?.startsWith("https://")),
  };
}

function sessionId(token: string | undefined) {
  return token && tokenPattern.test(token) ? sha256(token).toString("hex") : null;
}

export const getAdminSession = cache(async function getAdminSession() {
  const configured = process.env.ADMIN_PASSWORD_HASH ? configuredHash() : process.env.ADMIN_PASSWORD;
  if (!configured) return null;

  const id = sessionId((await cookies()).get(sessionCookie)?.value);
  if (!id) return null;

  const { db } = getDatabase();
  const [session] = await db
    .select({ id: adminSessions.id, expiresAt: adminSessions.expiresAt })
    .from(adminSessions)
    .where(and(eq(adminSessions.id, id), gt(adminSessions.expiresAt, new Date())))
    .limit(1);

  return session ?? null;
});

export async function requireAdminApi(): Promise<Response | null> {
  return (await getAdminSession()) ? null : adminJson({ error: "Authentication required." }, 401);
}

export async function requireAdminPage() {
  if (await getAdminSession()) return;

  const path = (await headers()).get(adminPathHeader) ?? "/admin";
  redirect(adminLoginPath(path));
}

export async function createAdminSession() {
  const { db } = getDatabase();
  const jar = await cookies();
  const previousId = sessionId(jar.get(sessionCookie)?.value);
  const token = randomBytes(32).toString("hex");
  const now = new Date();
  const expiresAt = new Date(now.getTime() + sessionLifetime);

  await db.transaction(async (tx) => {
    await tx.delete(adminSessions).where(lte(adminSessions.expiresAt, now));
    if (previousId) await tx.delete(adminSessions).where(eq(adminSessions.id, previousId));

    await tx.insert(adminSessions).values({ id: sha256(token).toString("hex"), expiresAt });
  });

  jar.set(sessionCookie, token, { ...adminCookieOptions(), expires: expiresAt });
}

export async function destroyAdminSession() {
  const jar = await cookies();
  const id = sessionId(jar.get(sessionCookie)?.value);
  if (id) {
    const { db } = getDatabase();
    await db.delete(adminSessions).where(eq(adminSessions.id, id));
  }

  jar.set(sessionCookie, "", { ...adminCookieOptions(), maxAge: 0 });
}

export function resetLoginAttemptsForTests() {
  attemptsByIp.clear();
}

export function requestIp(requestHeaders: Headers) {
  const trustProxy = process.env.TRUST_PROXY === "true";
  const forwardedIp = trustProxy
    ? requestHeaders.get("x-forwarded-for")?.split(",").at(-1)?.trim()
    : undefined;
  return forwardedIp && isIP(forwardedIp) ? forwardedIp : "direct";
}

export function reserveLoginAttempt(requestHeaders: Headers, now = Date.now()) {
  let key = requestIp(requestHeaders);

  for (const [ip, bucket] of attemptsByIp) {
    if (bucket.expiresAt <= now) attemptsByIp.delete(ip);
  }
  if (attemptsByIp.size >= 1024 && !attemptsByIp.has(key)) key = "overflow";

  const bucket = attemptsByIp.get(key) ?? { count: 0, expiresAt: now + attemptWindow };
  if (bucket.count >= attemptLimit) {
    return { retryAfter: Math.ceil((bucket.expiresAt - now) / 1000) };
  }

  // Reserve before scrypt so concurrent guesses count against the same window.
  bucket.count++;
  attemptsByIp.set(key, bucket);

  return {
    release() {
      if (attemptsByIp.get(key) !== bucket) return;
      bucket.count--;
      if (bucket.count === 0) attemptsByIp.delete(key);
    },
  };
}

export function adminJson(body: unknown, status = 200, headers?: HeadersInit) {
  const responseHeaders = new Headers(headers);
  responseHeaders.set("Cache-Control", "no-store");
  return Response.json(body, { status, headers: responseHeaders });
}

function trustedOrigin(request: Request): string {
  const configuredSite = process.env.NEXT_PUBLIC_SITE_URL;
  if (configuredSite) {
    try {
      return new URL(configuredSite).origin;
    } catch {
      // Fall through to request URL.
    }
  }
  const url = new URL(request.url);
  const proto = process.env.TRUST_PROXY === "true"
    ? (request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() || url.protocol.replace(":", ""))
    : url.protocol.replace(":", "");
  const host = request.headers.get("host") ?? url.host;
  return `${proto}://${host}`;
}

function publicAllowedOrigins(): Set<string> {
  const raw = process.env.PUBLIC_ALLOWED_ORIGINS ?? "";
  const origins = new Set<string>();
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    try {
      origins.add(new URL(trimmed).origin);
    } catch {
      // Ignore malformed entries.
    }
  }
  return origins;
}

export function requireSameOrigin(request: Request, allowNavigation = false, allowPublicOrigins = false): Response | null {
  const fetchSite = request.headers.get("sec-fetch-site");
  const origin = request.headers.get("origin");
  const expected = trustedOrigin(request);

  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    return adminJson({ error: "Origin is not allowed." }, 403);
  }

  if (origin) {
    const allowed = origin === expected || (allowPublicOrigins && publicAllowedOrigins().has(origin));
    if (!allowed) {
      return adminJson({ error: "Origin is not allowed." }, 403);
    }
    return null;
  }

  if (fetchSite === "same-origin" ||
    (allowNavigation && request.method === "GET" && (!fetchSite || fetchSite === "none"))) {
    return null;
  }

  return adminJson({ error: "Origin is not allowed." }, 403);
}

export function requireJsonContentType(request: Request): Response | null {
  const mediaType = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (mediaType !== "application/json") {
    return adminJson({ error: "Content-Type must be application/json." }, 415);
  }
  return null;
}

export async function readBoundedBody(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; data: Uint8Array<ArrayBuffer> } | { ok: false; response: Response }> {
  const contentLength = Number(request.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    return { ok: false, response: adminJson({ error: "Request body too large." }, 413) };
  }

  if (!request.body) {
    return { ok: false, response: adminJson({ error: "Invalid request body." }, 400) };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, response: adminJson({ error: "Request body too large." }, 413) };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, response: adminJson({ error: "Invalid request body." }, 400) };
  }

  return { ok: true, data: Buffer.concat(chunks) };
}

export async function readBoundedJson(
  request: Request,
  maxBytes = maxJsonBodyBytes,
): Promise<{ ok: true; data: unknown } | { ok: false; response: Response }> {
  const body = await readBoundedBody(request, maxBytes);
  if (!body.ok) {
    return body.response.status === 400
      ? { ok: false, response: adminJson({ error: "Invalid JSON body." }, 400) }
      : body;
  }
  try {
    return { ok: true, data: JSON.parse(new TextDecoder().decode(body.data)) };
  } catch {
    return { ok: false, response: adminJson({ error: "Invalid JSON body." }, 400) };
  }
}
