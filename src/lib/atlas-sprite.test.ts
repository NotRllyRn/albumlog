import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";

import {
  ensureAtlasSprite,
  isValidAtlasSpriteName,
  readAtlasSpriteFile,
} from "./atlas-sprite";

describe("atlas-sprite", () => {
  const originalMediaDir = process.env.MEDIA_DIR;
  let tempDir: string | null = null;

  afterEach(async () => {
    if (originalMediaDir === undefined) delete process.env.MEDIA_DIR;
    else process.env.MEDIA_DIR = originalMediaDir;
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  });

  it("validates sprite filenames strictly to prevent traversal", () => {
    expect(isValidAtlasSpriteName("genres-0123456789abcdef0123.webp")).toBe(true);
    expect(isValidAtlasSpriteName("artists-abcdef0123456789abcd.webp")).toBe(true);
    expect(isValidAtlasSpriteName("../genres-0123456789abcdef0123.webp")).toBe(false);
    expect(isValidAtlasSpriteName("genres-0123456789abcdef0123.webp.json")).toBe(false);
    expect(isValidAtlasSpriteName("other-0123456789abcdef0123.webp")).toBe(false);
    expect(isValidAtlasSpriteName("genres-short.webp")).toBe(false);
  });

  it("packs local images into a cached WebP sprite sheet, deduplicates shared paths, and omits missing tiles", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "albumlog-atlas-sprite-"));
    process.env.MEDIA_DIR = tempDir;

    const red = await sharp({
      create: { width: 120, height: 120, channels: 3, background: { r: 220, g: 40, b: 40 } },
    })
      .jpeg()
      .toBuffer();
    const blue = await sharp({
      create: { width: 120, height: 120, channels: 3, background: { r: 30, g: 90, b: 220 } },
    })
      .jpeg()
      .toBuffer();

    await writeFile(join(tempDir, "a.jpg"), red);
    await writeFile(join(tempDir, "b.jpg"), blue);

    const entries = [
      { id: "g1", mediaPath: "a.jpg" },
      { id: "g2", mediaPath: "b.jpg" },
      { id: "g3", mediaPath: "a.jpg" }, // deduplicated with g1
      { id: "g4", mediaPath: "missing.jpg" }, // fails read, should be omitted from slots
      { id: "g5", mediaPath: null },
    ];

    const built = await ensureAtlasSprite("genres", entries, 64);
    expect(built.sprite).not.toBeNull();
    expect(built.sprite!.tileSize).toBe(64);
    expect(built.sprite!.cols).toBe(2);
    expect(built.sprite!.url).toMatch(/^\/api\/media\/atlas\/genres-[0-9a-f]{20}\.webp$/);
    expect(built.slots.get("g1")).toBe(0);
    expect(built.slots.get("g2")).toBe(1);
    expect(built.slots.get("g3")).toBe(0);
    expect(built.slots.has("g4")).toBe(false);
    expect(built.slots.has("g5")).toBe(false);

    const fileName = built.sprite!.url.split("/").pop()!;
    const bytes = await readAtlasSpriteFile(fileName);
    expect(bytes).not.toBeNull();
    const meta = await sharp(bytes!).metadata();
    expect(meta.format).toBe("webp");
    expect(meta.width).toBe(128);
    expect(meta.height).toBe(128);

    // Second call hits disk cache and preserves failed-slot omission.
    const cached = await ensureAtlasSprite("genres", entries, 64);
    expect(cached.sprite).toEqual(built.sprite);
    expect(cached.slots.get("g1")).toBe(0);
    expect(cached.slots.get("g2")).toBe(1);
    expect(cached.slots.get("g3")).toBe(0);
    expect(cached.slots.has("g4")).toBe(false);
  });
});
