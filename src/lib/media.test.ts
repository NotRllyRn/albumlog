import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GET } from "@/app/api/media/[...path]/route";
import { isMediaPath, mediaUrl, parseThumbnailWidth } from "./media-path";
import { imageExtension, maxImageBytes, readImage, storeImage } from "./media";

const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]);

describe("media", () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "albumlog-media-test-"));
    const media = join(directory, "media");
    await mkdir(media);
    vi.stubEnv("MEDIA_DIR", media);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  });

  it.each([
    "../secret.jpg", "covers/../../secret.jpg", "/absolute.jpg", "covers\\secret.jpg",
    "covers/%2e%2e/secret.jpg", "covers//secret.jpg", "cover.svg", "covers/.secret.jpg",
    "x.png?query=1", "cover.png\n", "cover.png\u0000",
    "covers/cover.png",
  ])("blocks unsafe media path %j", async (path) => {
    expect(isMediaPath(path)).toBe(false);
    expect(mediaUrl(path)).toBeNull();
    expect(await readImage(path)).toBeNull();
  });

  it("serves only regular flat files and rejects symlinks even within the media directory", async () => {
    const outside = join(directory, "secret.png");
    const inside = join(directory, "media", "cover.png");
    const nested = join(directory, "media", "nested");
    await writeFile(outside, png);
    await writeFile(inside, png);
    await mkdir(nested);
    await writeFile(join(nested, "cover.png"), png);
    await mkdir(join(directory, "media", "directory.png"));
    await symlink(outside, join(directory, "media", "alias.png"));
    await symlink(inside, join(directory, "media", "alias-inside.png"));
    await symlink(directory, join(directory, "media", "outside"));
    expect(await readImage("cover.png")).toEqual({ bytes: png, type: "image/png" });
    expect(await readImage("alias.png")).toBeNull();
    expect(await readImage("alias-inside.png")).toBeNull();
    expect(await readImage("directory.png")).toBeNull();
    expect(await readImage("outside/secret.png")).toBeNull();
    expect(await readImage("nested/cover.png")).toBeNull();
  });

  it("detects JPEG, PNG, and WebP bytes and rejects other types or oversized files", async () => {
    expect(imageExtension(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe(".jpg");
    expect(imageExtension(png)).toBe(".png");
    expect(imageExtension(Buffer.from("RIFFxxxxWEBPVP8X"))).toBe(".webp");
    expect(imageExtension(Buffer.from("RIFFxxxxWEBPFAKE"))).toBeNull();
    expect(await storeImage(Buffer.from("<svg></svg>"))).toBeNull();
    const tooBig = Buffer.alloc(maxImageBytes + 1);
    png.copy(tooBig);
    expect(await storeImage(tooBig)).toBeNull();
    await writeFile(join(directory, "media", "oversized.png"), tooBig);
    expect(await readImage("oversized.png")).toBeNull();
  });

  it("stores unique image names and serves their bytes with immutable caching", async () => {
    const [first, second] = await Promise.all([storeImage(png), storeImage(png)]);
    expect(first?.path).toMatch(/^[\da-f-]+\.png$/);
    expect(second?.path).not.toBe(first?.path);
    expect(first?.url).toBe(mediaUrl(first?.path));

    const request = new Request(`http://albumlog.test${first!.url}`);
    const response = await GET(request, { params: Promise.resolve({ path: [first!.path] }) });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(Buffer.from(await response.arrayBuffer())).toEqual(png);
    expect((await GET(request, { params: Promise.resolve({ path: ["..", "secret.png"] }) })).status).toBe(404);
  });

  it("serves cached WebP thumbnails only for allow-listed widths and rejects arbitrary sizes", async () => {
    expect(parseThumbnailWidth("96")).toBe(96);
    expect(parseThumbnailWidth("192")).toBe(192);
    expect(parseThumbnailWidth("320")).toBe(320);
    expect(parseThumbnailWidth("500")).toBeNull();
    expect(parseThumbnailWidth("abc")).toBeNull();

    const large = await sharp({
      create: { width: 600, height: 600, channels: 3, background: { r: 180, g: 60, b: 40 } },
    }).jpeg().toBuffer();
    const stored = await storeImage(large);
    expect(stored).not.toBeNull();
    expect(mediaUrl(stored!.path, 192)).toBe(`/api/media/${stored!.path}?w=192`);

    const bad = await GET(
      new Request(`http://albumlog.test/api/media/${stored!.path}?w=999`),
      { params: Promise.resolve({ path: [stored!.path] }) },
    );
    expect(bad.status).toBe(400);

    const thumbRes = await GET(
      new Request(`http://albumlog.test${mediaUrl(stored!.path, 192)}`),
      { params: Promise.resolve({ path: [stored!.path] }) },
    );
    expect(thumbRes.status).toBe(200);
    expect(thumbRes.headers.get("content-type")).toBe("image/webp");
    const thumbBytes = Buffer.from(await thumbRes.arrayBuffer());
    const meta = await sharp(thumbBytes).metadata();
    expect(meta.format).toBe("webp");
    expect(meta.width).toBe(192);
    expect(meta.height).toBe(192);
  });
});
