import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { POST as enrich } from "@/app/api/admin/albums/[id]/enrich/route";
import { POST as checkArtwork } from "@/app/api/admin/artists/check-artwork/route";

const { requireAdminApi } = vi.hoisted(() => ({ requireAdminApi: vi.fn() }));
vi.mock("@/lib/auth", async (original) => ({ ...await original<typeof import("@/lib/auth")>(), requireAdminApi }));

const validId = "c56f4608-3b25-47c1-8446-83dd1b1df43a";
const context = (id = validId) => ({ params: Promise.resolve({ id }) });

function post(body?: unknown, origin = "https://albumlog.example") {
  return new Request("https://albumlog.example/api", {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

describe("enrichment write APIs", () => {
  beforeEach(() => {
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://albumlog.example");
    requireAdminApi.mockReset().mockResolvedValue(null);
  });
  afterEach(() => vi.unstubAllEnvs());

  it("requires an admin session for both endpoints", async () => {
    requireAdminApi.mockImplementation(async () => new Response(null, { status: 401 }));
    expect((await enrich(post(), context())).status).toBe(401);
    expect((await checkArtwork(post())).status).toBe(401);
  });

  it("rejects cross-origin admin requests", async () => {
    expect((await enrich(post({}, "https://elsewhere.example"), context())).status).toBe(403);
    expect((await checkArtwork(post({}, "https://elsewhere.example"))).status).toBe(403);
  });

  it("rejects invalid UUID and option types", async () => {
    expect((await enrich(post(), context("bogus"))).status).toBe(400);
    expect((await enrich(post({ includeFallbacks: "true" }), context())).status).toBe(400);
    expect((await checkArtwork(post({ artistId: "bogus" }))).status).toBe(400);
  });
});
