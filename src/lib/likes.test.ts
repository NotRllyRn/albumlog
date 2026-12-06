import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GET as albumDetail } from "@/app/api/albums/[slug]/route";
import { GET as bootstrap, POST as like } from "@/app/api/likes/route";
import { GET as postDetail } from "@/app/api/posts/[slug]/route";
import { getDatabase } from "@/db";
import { albums, likes, posts } from "@/db/schema";
import { createVisitorToken, getVisitorHash, hashVisitorToken, reserveLikeToggle, visitorCookie } from "@/lib/likes";

const origin = "https://albumlog.test";
const dbUrl = process.env.ALBUMLOG_TEST_LIKES_DATABASE_URL;
const forwarded = (ip: string) => new Headers({ "x-forwarded-for": ip });

function request(body: unknown, cookie?: string, headers: HeadersInit = {}) {
  const options = new Headers({
    Origin: origin, "Content-Type": "application/json", "x-forwarded-for": "192.0.2.100",
  });
  if (cookie) options.set("Cookie", cookie);
  new Headers(headers).forEach((value, key) => options.set(key, value));
  return new Request(origin + "/api/likes", { method: "POST", headers: options, body: JSON.stringify(body) });
}

afterEach(() => vi.unstubAllEnvs());

describe("visitor identity and rate limits", () => {
  it("issues a 32-byte token, keys its hash with the secret, and ignores malformed cookies", () => {
    vi.stubEnv("SESSION_SECRET", "one");
    const token = createVisitorToken();
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(createVisitorToken()).not.toBe(token);
    const hash = hashVisitorToken(token);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toBe(token);
    expect(getVisitorHash(request({}, `another=value; ${visitorCookie}=${token}`))).toBe(hash);
    expect(getVisitorHash(request({}, `${visitorCookie}=malformed`))).toBeNull();
    expect(hashVisitorToken(token + "\n")).toBeNull();
    vi.stubEnv("SESSION_SECRET", "two");
    expect(hashVisitorToken(token)).not.toBe(hash);
    vi.stubEnv("SESSION_SECRET", undefined);
    expect(hashVisitorToken(token)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("ignores spoofed addresses unless TRUST_PROXY is set and resets the window on expiry", () => {
    vi.stubEnv("TRUST_PROXY", "false");
    const now = Date.now();
    for (let i = 0; i < 60; i++) {
      expect(reserveLikeToggle(forwarded(`192.0.2.${i + 1}`), null, now)).toBe(0);
    }
    expect(reserveLikeToggle(forwarded("192.0.2.201"), null, now)).toBe(600);
    expect(reserveLikeToggle(forwarded("192.0.2.201"), null, now + 599_001)).toBe(1);
    expect(reserveLikeToggle(forwarded("192.0.2.201"), null, now + 600_000)).toBe(0);
  });

  it("uses the trusted proxy's final address and also limits one cookie across IPs", () => {
    vi.stubEnv("TRUST_PROXY", "true");
    const visitorHash = hashVisitorToken(createVisitorToken());
    for (let i = 1; i <= 60; i++) {
      expect(reserveLikeToggle(forwarded(`198.51.100.201, 198.51.100.${i}`), visitorHash)).toBe(0);
    }
    expect(reserveLikeToggle(forwarded("198.51.100.61"), visitorHash)).toBeGreaterThan(0);
    expect(reserveLikeToggle(forwarded("198.51.100.61"), null)).toBe(0);

    for (let i = 1; i <= 60; i++) expect(reserveLikeToggle(forwarded(`192.0.2.${i}, 203.0.113.10`), null)).toBe(0);
    expect(reserveLikeToggle(forwarded("192.0.2.61, 203.0.113.10"), null)).toBeGreaterThan(0);
    expect(reserveLikeToggle(forwarded("192.0.2.1, 203.0.113.11"), null)).toBe(0);
  });

  it("bootstraps independent visitors and rejects a toggle without a session", async () => {
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", origin);
    vi.stubEnv("COOKIE_SECURE", "true");
    const url = origin + "/api/likes";
    const [first, second] = await Promise.all([bootstrap(new Request(url)), bootstrap(new Request(url))]);
    expect(await first.json()).toEqual({ ok: true });
    const setCookie = first.headers.get("set-cookie")!;
    expect(setCookie).toMatch(/^albumlog_visitor=[a-f0-9]{64};/);
    expect(setCookie).toMatch(/HttpOnly/i);
    expect(setCookie).toMatch(/Secure/i);
    expect(setCookie).toMatch(/SameSite=lax/i);
    expect(second.headers.get("set-cookie")).not.toBe(setCookie);
    const existing = await bootstrap(new Request(url, { headers: { Cookie: setCookie.split(";")[0] } }));
    expect(existing.headers.get("set-cookie")).toBeNull();

    const rejected = await like(request({ albumId: randomUUID() }));
    expect(rejected.status).toBe(409);
    expect(await rejected.json()).toEqual({ error: "Visitor session initialized; retry request" });
    expect(rejected.headers.get("set-cookie")).toMatch(/^albumlog_visitor=[a-f0-9]{64};/);
  });

  it("rejects cross-site and ambiguous like requests before connecting to the database", async () => {
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", origin);
    expect((await like(request({}, undefined, { Origin: "https://external.test" }))).status).toBe(403);
    expect((await like(request({}, undefined, { "Content-Type": "text/plain" }))).status).toBe(415);
    for (const body of [{}, null, { albumId: "bad" }, { albumId: randomUUID(), postId: randomUUID() }, { postId: null }]) {
      expect((await like(request(body))).status).toBe(400);
    }
  });
});

// Dedicated, migrated database. This suite resets likes and their target tables.
describe.skipIf(!dbUrl)("like routes with PostgreSQL", () => {
  let db: ReturnType<typeof getDatabase>["db"];

  beforeEach(async () => {
    vi.stubEnv("DATABASE_URL", dbUrl);
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", origin);
    vi.stubEnv("TRUST_PROXY", "true");
    vi.stubEnv("SESSION_SECRET", "integration-test-salt");
    vi.stubEnv("COOKIE_SECURE", "true");
    db = getDatabase().db;
    await db.execute(sql`truncate albums, posts cascade`);
  });

  afterAll(async () => {
    vi.stubEnv("DATABASE_URL", dbUrl);
    await getDatabase().pool.end();
    vi.unstubAllEnvs();
  });

  it("toggles album likes, persists a protected cookie, and exposes visitor state in album detail", async () => {
    const [{ id: albumId }] = await db.insert(albums).values({ slug: "test", title: "Test", status: "reviewed" }).returning();
    const boot = await bootstrap(new Request(origin + "/api/likes"));
    const cookie = boot.headers.get("set-cookie")!.split(";")[0];
    expect(await (await like(request({ albumId }, cookie))).json()).toEqual({ liked: true, count: 1 });
    const stateUrl = origin + "/api/likes?targetType=album&targetId=" + albumId;
    const state = await bootstrap(new Request(stateUrl, { headers: { Cookie: cookie } }));
    expect(state.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await state.json()).toEqual({ liked: true, count: 1 });
    expect(await (await bootstrap(new Request(stateUrl))).json()).toEqual({ liked: false, count: 1 });
    const [row] = await db.select().from(likes);
    expect(row).toMatchObject({ albumId, postId: null, visitorHash: getVisitorHash(request({}, cookie)) });

    const context = { params: Promise.resolve({ slug: "test" }) };
    const detail = await albumDetail(new Request(origin + "/api/albums/test", { headers: { Cookie: cookie } }), context);
    expect(detail.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await detail.json()).toMatchObject({ likeCount: 1, visitorLiked: true });
    expect(await (await albumDetail(new Request(origin + "/api/albums/test"), context)).json())
      .toMatchObject({ likeCount: 1, visitorLiked: false });
    const unlike = await like(request({ albumId }, cookie));
    expect(unlike.headers.get("set-cookie")).toBeNull();
    expect(await unlike.json()).toEqual({ liked: false, count: 0 });
  });

  it("writes no votes without a cookie and serializes concurrent toggles after bootstrap", async () => {
    const [{ id: albumId }] = await db.insert(albums).values({
      slug: "first", title: "First", status: "reviewed",
    }).returning();
    const rejected = await like(request({ albumId }));
    expect(rejected.status).toBe(409);
    expect(await db.select().from(likes)).toEqual([]);
    const boot = await bootstrap(new Request(origin + "/api/likes"));
    const cookie = boot.headers.get("set-cookie")!.split(";")[0];
    const results = await Promise.all([like(request({ albumId }, cookie)), like(request({ albumId }, cookie))]);
    expect(results.map((response) => response.headers.get("set-cookie"))).toEqual([null, null]);
    expect(await Promise.all(results.map((result) => result.json()))).toEqual(expect.arrayContaining([
      { liked: true, count: 1 }, { liked: false, count: 0 },
    ]));
    expect(await db.select().from(likes)).toEqual([]);
  });

  it("serializes concurrent toggles and returns post state without exposing other visitors", async () => {
    const [{ id: postId }] = await db.insert(posts).values({
      slug: "test", title: "Post", bodyMd: "Text", published: true,
    }).returning();
    const cookie = `${visitorCookie}=${createVisitorToken()}`;
    const results = await Promise.all([like(request({ postId }, cookie)), like(request({ postId }, cookie))]);
    expect(await Promise.all(results.map((result) => result.json()))).toEqual(expect.arrayContaining([
      { liked: true, count: 1 }, { liked: false, count: 0 },
    ]));
    expect(await db.select().from(likes)).toEqual([]);
    await like(request({ postId }, cookie));
    const second = await like(request({ postId }, `${visitorCookie}=${createVisitorToken()}`));
    expect(await second.json()).toEqual({ liked: true, count: 2 });
    expect(await (await postDetail(new Request(origin + "/api/posts/test", { headers: { Cookie: cookie } }), {
      params: Promise.resolve({ slug: "test" }),
    })).json()).toMatchObject({ likeCount: 2, visitorLiked: true });
  });

  it("rejects absent, hidden, in-progress and unpublished targets without setting a cookie", async () => {
    const [hidden, inProgress] = await db.insert(albums).values([
      { slug: "hidden", title: "Hidden", status: "reviewed", hidden: true },
      { slug: "progress", title: "In Progress", status: "in_progress" },
    ]).returning();
    const [draft] = await db.insert(posts).values({ slug: "draft", title: "Draft", bodyMd: "" }).returning();
    for (const target of [{ albumId: hidden.id }, { albumId: inProgress.id }, { albumId: randomUUID() }, { postId: draft.id }]) {
      const response = await like(request(target, `${visitorCookie}=${createVisitorToken()}`));
      expect(response.status).toBe(404);
      expect(response.headers.get("set-cookie")).toBeNull();
    }
    expect(await db.select().from(likes)).toEqual([]);
  });

  it("emits 429 and Retry-After when one IP exhausts its allowance", async () => {
    const ip = "203.0.113.200";
    for (let i = 0; i < 60; i++) reserveLikeToggle(forwarded(ip), null);
    const response = await like(request({ postId: randomUUID() }, `${visitorCookie}=${createVisitorToken()}`, { "x-forwarded-for": ip }));
    expect(response.status).toBe(429);
    expect(Number(response.headers.get("Retry-After"))).toBeGreaterThan(0);
  });
});
