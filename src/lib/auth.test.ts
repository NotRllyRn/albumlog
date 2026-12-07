import { scryptSync, timingSafeEqual } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

import { adminLoginPath, safeAdminPath } from "./admin-path";
import {
  adminCookieOptions,
  requireJsonContentType,
  requireSameOrigin,
  reserveLoginAttempt,
  resetLoginAttemptsForTests,
  verifyAdminPassword,
} from "./auth";
import { albumProgress } from "./admin-dashboard";
import { aliasedTrackPrefix } from "./spotify-progress";

vi.mock("node:crypto", async (importOriginal) => {
  const crypto = await importOriginal<typeof import("node:crypto")>();
  return { ...crypto, timingSafeEqual: vi.fn(crypto.timingSafeEqual) };
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("owner password", () => {
  it("fails closed without credentials", async () => {
    vi.stubEnv("ADMIN_PASSWORD", undefined);
    vi.stubEnv("ADMIN_PASSWORD_HASH", undefined);
    expect(await verifyAdminPassword("anything")).toBe(false);
    expect(timingSafeEqual).not.toHaveBeenCalled();
  });

  it("uses timing-safe comparison on fixed-length SHA-256 digests", async () => {
    vi.stubEnv("ADMIN_PASSWORD_HASH", undefined);
    vi.stubEnv("ADMIN_PASSWORD", "mixed-Case test password ");
    expect(await verifyAdminPassword("mixed-Case test password ")).toBe(true);
    expect(await verifyAdminPassword("wrong")).toBe(false);
    expect(await verifyAdminPassword("a".repeat(1025))).toBe(false);
    expect(await verifyAdminPassword("")).toBe(false);
    const comparisons = vi.mocked(timingSafeEqual).mock.calls;
    expect(comparisons).toHaveLength(2);
    for (const [actual, expected] of comparisons) {
      expect(actual.byteLength).toBe(32);
      expect(expected.byteLength).toBe(32);
    }
  });

  it.each([32, 64])("verifies a %i-byte colon-delimited scrypt digest and prefers it over plaintext", async (bytes) => {
    const salt = "unit-test-salt";
    const digest = scryptSync("hash-only password", salt, bytes).toString("hex");
    vi.stubEnv("ADMIN_PASSWORD", "old password");
    vi.stubEnv("ADMIN_PASSWORD_HASH", `scrypt:${salt}:${digest}`);

    expect(await verifyAdminPassword("hash-only password")).toBe(true);
    expect(await verifyAdminPassword("old password")).toBe(false);
    expect(vi.mocked(timingSafeEqual).mock.calls[0]?.[0].byteLength).toBe(bytes);
  });

  it("refuses invalid hashes even if a plaintext password exists", async () => {
    vi.stubEnv("ADMIN_PASSWORD", "fallback");
    vi.stubEnv("ADMIN_PASSWORD_HASH", "scrypt$salt$invalid");
    expect(await verifyAdminPassword("fallback")).toBe(false);
    expect(timingSafeEqual).not.toHaveBeenCalled();
  });
});

describe("admin cookie", () => {
  it.each([
    ["production", "http://localhost:3000", undefined, true],
    ["development", "https://albumlog.test", undefined, true],
    ["development", "http://localhost:3000", undefined, false],
    ["production", "https://albumlog.test", "false", false],
  ])("uses cookie flags in %s with %s and override %s", (environment, url, override, secure) => {
    vi.stubEnv("NODE_ENV", environment);
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", url);
    vi.stubEnv("COOKIE_SECURE", override);
    expect(adminCookieOptions()).toEqual({ httpOnly: true, sameSite: "lax", path: "/", secure });
  });
});

describe("login rate limit", () => {
  it("trusts X-Forwarded-For only when TRUST_PROXY=true and shares a direct bucket otherwise", () => {
    resetLoginAttemptsForTests();
    const start = Date.now();
    vi.stubEnv("TRUST_PROXY", "false");
    const directA = new Headers({ "X-Forwarded-For": "198.51.100.12" });
    const directB = new Headers({ "X-Forwarded-For": "198.51.100.99" });
    for (let i = 0; i < 10; i++) {
      expect(reserveLoginAttempt(directA, start).release).toBeTypeOf("function");
    }
    // Spoofed X-Forwarded-For shares the same direct bucket when proxy is untrusted.
    expect(reserveLoginAttempt(directB, start)).toEqual({ retryAfter: 900 });

    resetLoginAttemptsForTests();
    vi.stubEnv("TRUST_PROXY", "true");
    const headers = new Headers({ "X-Forwarded-For": "203.0.113.1, 198.51.100.12" });
    const reservations = Array.from({ length: 10 }, () => reserveLoginAttempt(headers, start));
    expect(reservations.every((reservation) => reservation.release)).toBe(true);
    expect(reserveLoginAttempt(headers, start)).toEqual({ retryAfter: 900 });

    const spoofedChain = new Headers({ "X-Forwarded-For": "203.0.113.100, 198.51.100.12" });
    expect(reserveLoginAttempt(spoofedChain, start + 1_000)).toEqual({ retryAfter: 899 });
    const otherIp = new Headers({ "X-Forwarded-For": "198.51.100.13" });
    expect(reserveLoginAttempt(otherIp, start).release).toBeTypeOf("function");
    expect(reserveLoginAttempt(headers, start + 900_000).release).toBeTypeOf("function");
  });

  it("releases successful attempts", () => {
    resetLoginAttemptsForTests();
    vi.stubEnv("TRUST_PROXY", "true");
    const headers = new Headers({ "X-Forwarded-For": "198.51.100.14" });
    for (let i = 0; i < 12; i++) {
      const attempt = reserveLoginAttempt(headers);
      expect(attempt.release).toBeTypeOf("function");
      attempt.release?.();
    }
  });
});

describe("album progress ordering", () => {
  it("aligns track progress to ordered tracklist slots when earlier tracks are unplayed", () => {
    const progress = albumProgress(
      [
        { trackSpotifyId: "sp-1", playedMs: 100, durationMs: 100, completed: true },
        { trackSpotifyId: "sp-2", playedMs: 50, durationMs: 100, completed: false },
      ],
      4,
      [{ spotifyId: "sp-2", discNumber: 1, trackNumber: 2 }],
    );
    expect(progress.trackProgress).toEqual([1, 0.5, 0, 0]);
    expect(progress.totalTracks).toBe(4);
  });
  it("keeps unmatched plays out of reserved unplayed catalog slots", () => {
    const progress = albumProgress(
      [{ trackSpotifyId: "sp-unmatched", playedMs: 100, durationMs: 100, completed: true }],
      3,
      [
        { spotifyId: "sp-1", discNumber: 1, trackNumber: 1 },
        { spotifyId: "sp-3", discNumber: 1, trackNumber: 3 },
      ],
    );
    expect(progress.trackProgress).toEqual([0, 1, 0]);
  });

  it("reports the best single edition rather than combining partial spins", () => {
    const partial = (prefix: string) => Array.from({ length: 6 }, (_, i) => ({
      trackSpotifyId: `${prefix}track-${i}`, playedMs: 100, durationMs: 100, completed: true,
    }));
    const progress = albumProgress([...partial(""), ...partial(aliasedTrackPrefix("other-edition"))], 10);
    expect(progress).toMatchObject({ totalTracks: 10, tracksPlayed: 6, completionRatio: 0.6 });
  });

  it("uses the stored alternate-edition total after playback moves away", () => {
    const prefix = aliasedTrackPrefix("five-track-alternate");
    const tracked = Array.from({ length: 4 }, (_, index) => ({
      trackSpotifyId: prefix + index, editionTotalTracks: 5, playedMs: 100, durationMs: 100, completed: true,
    }));
    expect(albumProgress(tracked, 10)).toMatchObject({ tracksPlayed: 4, totalTracks: 5, completionRatio: 0.8 });
  });

  it("uses a larger live Spotify total even when direct catalog metadata is present", () => {
    const tracked = ["one", "two"].map((trackSpotifyId) => ({ trackSpotifyId, playedMs: 100, durationMs: 100, completed: true }));
    expect(albumProgress(tracked, 2, undefined, { edition: "", totalTracks: 10 }))
      .toMatchObject({ tracksPlayed: 2, totalTracks: 10, completionRatio: 0.2 });
  });

  it("deduplicates track IDs and caps reported progress with a live edition total", () => {
    const complete = { trackSpotifyId: "repeat", playedMs: 100, durationMs: 100, completed: true };
    const tracked = Array.from({ length: 12 }, (_, index) => ({ ...complete, trackSpotifyId: `track-${index}` }));
    expect(albumProgress([complete, complete], 10)).toMatchObject({ tracksPlayed: 1, totalTracks: 10, completionRatio: 0.1 });
    expect(albumProgress(tracked, 10, undefined, { edition: "", totalTracks: 10 }))
      .toMatchObject({ tracksPlayed: 10, totalTracks: 10, completionRatio: 1 });
  });

  it("reserves progress for distinct legacy tracks with the same catalog position", () => {
    const ids = ["one", "two", "three"];
    const tracked = ids.map((trackSpotifyId) => ({ trackSpotifyId, playedMs: 100, durationMs: 100, completed: true }));
    const catalog = ids.slice(0, 2).map((spotifyId) => ({ spotifyId, discNumber: 1, trackNumber: 1 }));
    expect(albumProgress(tracked, 2, catalog)).toMatchObject({
      tracksPlayed: 3, totalTracks: 3, completionRatio: 1, trackProgress: [1, 1, 1],
    });
  });

  it("preserves unmatched completed legacy tracks alongside partial catalog-matched tracks", () => {
    const catalog = [
      { spotifyId: "cat-1", discNumber: 1, trackNumber: 1 },
      { spotifyId: "cat-2", discNumber: 1, trackNumber: 2 },
    ];
    const tracked = [
      { trackSpotifyId: "cat-1", playedMs: 25, durationMs: 100, completed: false },
      { trackSpotifyId: "cat-2", playedMs: 25, durationMs: 100, completed: false },
      { trackSpotifyId: "extra-1", playedMs: 100, durationMs: 100, completed: true },
      { trackSpotifyId: "extra-2", playedMs: 100, durationMs: 100, completed: true },
    ];
    expect(albumProgress(tracked, 2, catalog)).toMatchObject({
      tracksPlayed: 2, totalTracks: 4, completionRatio: 0.625, trackProgress: [0.25, 0.25, 1, 1],
    });
  });
});

describe("origin and content-type guards", () => {
  it("rejects HTTP origin when NEXT_PUBLIC_SITE_URL is HTTPS", () => {
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://albumlog.test");
    const req = new Request("http://albumlog.test/api/admin/login", {
      method: "POST",
      headers: { Origin: "http://albumlog.test" },
    });
    expect(requireSameOrigin(req)?.status).toBe(403);
  });

  it("rejects application/jsonp and accepts application/json with charset", () => {
    const jsonp = new Request("http://albumlog.test/api/admin/login", {
      method: "POST",
      headers: { "Content-Type": "application/jsonp" },
    });
    const jsonCharset = new Request("http://albumlog.test/api/admin/login", {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
    });
    expect(requireJsonContentType(jsonp)?.status).toBe(415);
    expect(requireJsonContentType(jsonCharset)).toBeNull();
  });
});

describe("return path", () => {
  it("preserves an admin path, query, and fragment", () => {
    const path = "/admin/albums/record?sort=oldest#review";
    expect(safeAdminPath(path)).toBe(path);
    expect(adminLoginPath(path)).toBe(`/admin/login?next=${encodeURIComponent(path)}`);
  });

  it.each([
    undefined, "", "https://example.test/admin", "//example.test", "/admin\\@example.test",
    "/admin\n/record", "/admin/../www", "/admin/%2e%2e/www", "/administrator", "/admin/login/",
    "/admin/%6Cogin", "/admin/%incomplete",
  ])("falls back to the dashboard for %s", (path) => {
    expect(safeAdminPath(path)).toBe("/admin");
  });
});
