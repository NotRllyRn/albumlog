import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { notifyAlbumPendingReview } from "@/lib/discord";

const notice = {
  albumId: "album-id",
  title: "Album",
  artistName: "Artist",
  coverUrl: "https://i.scdn.co/image/cover",
};
const webhook = "https://discord.com/api/webhooks/test/secret";
const request = vi.fn<typeof fetch>();

beforeEach(() => {
  request.mockReset();
  vi.stubGlobal("fetch", request);
  vi.stubEnv("DISCORD_WEBHOOK_URL", webhook);
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://albumlog.test/");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("Discord review notifications", () => {
  it.each([undefined, "", "  ", "http://discord.com/api/webhooks/example", "file:///tmp/discord"])("skips the webhook when its URL is %j", async (value) => {
    vi.stubEnv("DISCORD_WEBHOOK_URL", value);
    await notifyAlbumPendingReview(notice);
    expect(request).not.toHaveBeenCalled();
  });

  it("posts an embed with the Admin album link", async () => {
    request.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await notifyAlbumPendingReview(notice);
    const [url, init] = request.mock.calls[0];
    expect(url).toBe(webhook);
    expect(init).toMatchObject({ method: "POST", signal: expect.any(AbortSignal) });
    expect(JSON.parse(String(init?.body))).toEqual({
      allowed_mentions: { parse: [] },
      embeds: [{
        author: { name: "Artist" },
        title: "Album",
        description: "Ready for review",
        thumbnail: { url: notice.coverUrl },
        url: "https://albumlog.test/admin/albums/album-id",
      }],
    });
  });

  it("omits the thumbnail when no cover is known", async () => {
    request.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await notifyAlbumPendingReview({ ...notice, coverUrl: null });
    const { embeds } = JSON.parse(String(request.mock.calls[0][1]?.body));
    expect(embeds[0]).not.toHaveProperty("thumbnail");
  });

  it("logs HTTP and timeout failures without throwing or exposing the webhook", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    request.mockResolvedValueOnce(new Response(null, { status: 500 }));
    request.mockRejectedValueOnce(new DOMException(webhook, "TimeoutError"));
    await expect(notifyAlbumPendingReview(notice)).resolves.toBeUndefined();
    await expect(notifyAlbumPendingReview(notice)).resolves.toBeUndefined();
    expect(log.mock.calls).toEqual([["Discord notification failed", 500], ["Discord notification failed"]]);
  });
});
