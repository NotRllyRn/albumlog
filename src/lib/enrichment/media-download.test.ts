import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { maxImageBytes, readImage } from "@/lib/media";

import { downloadImage, fetchRemoteImage } from "./media-download";

const { lookup, request } = vi.hoisted(() => ({ lookup: vi.fn(), request: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup }));
vi.mock("node:https", () => ({ request }));

const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0x00]);
const publicIp = { address: "93.184.216.34", family: 4 };

type Reply = { statusCode: number; headers: Record<string, string>; body: Buffer[] };
type LookupOptions = {
  lookup: (
    name: string, options: { all: true }, callback: (error: Error | null, addresses: typeof publicIp[]) => void,
  ) => void;
};

function serve(...replies: Reply[]) {
  request.mockImplementation((url: URL, options: LookupOptions, onResponse: (response: Readable) => void) =>
    Object.assign(new EventEmitter(), {
      end() {
        options.lookup(url.hostname, { all: true }, (error, addresses) => {
          expect(error).toBeNull();
          expect(addresses).toEqual([publicIp]);
        });
        const reply = replies.shift()!;
        onResponse(Object.assign(Readable.from(reply.body), { statusCode: reply.statusCode, headers: reply.headers }));
      },
    }));
}

describe("artwork downloads", () => {
  beforeEach(() => {
    lookup.mockReset().mockResolvedValue([publicIp]);
    request.mockReset();
  });

  afterEach(() => vi.unstubAllEnvs());

  it.each([
    "http://cover.example/image.jpg", "https://cover.example:8443/image.jpg", "https://user@cover.example/image.jpg",
    "https://127.0.0.1/art", "https://2130706433/art", "https://169.254.169.254/art", "https://10.0.0.1/art",
    "https://172.16.0.9/art", "https://192.168.0.1/art", "https://100.64.0.1/art", "https://[::1]/art",
    "https://[::ffff:7f00:1]/art", "https://[fe80::1]/art", "https://[fc00::1]/art",
  ])("rejects %s before connecting", async (url) => {
    await expect(fetchRemoteImage(url)).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  });

  it("rejects DNS results containing any private address", async () => {
    lookup.mockResolvedValue([publicIp, { address: "127.0.0.1", family: 4 }]);
    await expect(fetchRemoteImage("https://cover.example/image.jpg")).rejects.toThrow(/non-public/);
    expect(request).not.toHaveBeenCalled();
  });

  it("checks redirect destinations before connecting", async () => {
    serve({ statusCode: 302, headers: { location: "https://127.0.0.1/img" }, body: [] });
    await expect(fetchRemoteImage("https://cover.example/img")).rejects.toThrow(/non-public/);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("pins the public DNS address and stores a flat file after a valid redirect", async () => {
    const directory = await mkdtemp(join(tmpdir(), "albumlog-cover-test-"));
    vi.stubEnv("MEDIA_DIR", directory);
    serve(
      { statusCode: 307, headers: { location: "/art.jpg" }, body: [] },
      { statusCode: 200, headers: {}, body: [jpeg.subarray(0, 1), jpeg.subarray(1)] },
    );

    try {
      const path = await downloadImage("https://cover.example/image");
      expect(path).toMatch(/^[a-f0-9-]+\.jpg$/);
      expect(await readImage(path)).toEqual({ bytes: jpeg, type: "image/jpeg" });
      expect(request).toHaveBeenCalledTimes(2);
      expect(request.mock.calls[1][0].href).toBe("https://cover.example/art.jpg");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects inflated content lengths, oversized chunks, and forged image types", async () => {
    serve(
      { statusCode: 200, headers: { "content-length": String(maxImageBytes + 1) }, body: [] },
      { statusCode: 200, headers: {}, body: [Buffer.alloc(maxImageBytes), Buffer.alloc(1)] },
      { statusCode: 200, headers: { "content-type": "image/jpeg" }, body: [Buffer.from("<html>")] },
    );
    const url = "https://cover.example/image.jpg";
    await expect(fetchRemoteImage(url)).rejects.toThrow(/8 MiB/);
    await expect(fetchRemoteImage(url)).rejects.toThrow(/8 MiB/);
    await expect(fetchRemoteImage(url)).rejects.toThrow(/JPEG, PNG or WebP/);
  });
});
