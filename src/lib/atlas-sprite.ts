import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdir, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import sharp from "sharp";

import { readImage } from "@/lib/media";

export type AtlasSpriteKind = "genres" | "artists";

export type AtlasSpriteInfo = {
  url: string;
  tileSize: number;
  cols: number;
};

export type BuiltAtlasSprite = {
  sprite: AtlasSpriteInfo | null;
  slots: Map<string, number>;
};

const SPRITE_FILE_PATTERN = /^(genres|artists)-[0-9a-f]{20}\.webp$/;
const SPRITE_VERSION = "v2";

function atlasDirectory() {
  const base = resolve(/* turbopackIgnore: true */ process.env.MEDIA_DIR || "./data/media");
  return resolve(base, ".atlas");
}

export function isValidAtlasSpriteName(name: string) {
  return SPRITE_FILE_PATTERN.test(name);
}

export async function readAtlasSpriteFile(name: string): Promise<Buffer | null> {
  if (!isValidAtlasSpriteName(name)) return null;
  try {
    return await readFile(resolve(atlasDirectory(), name));
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && ["ENOENT", "ENOTDIR"].includes(String(error.code))) {
      return null;
    }
    throw error;
  }
}

const inflightSprites = globalThis as typeof globalThis & {
  albumlogAtlasSpritesInflight?: Map<string, Promise<BuiltAtlasSprite>>;
  albumlogAtlasFailedSlots?: Map<string, Set<number>>;
};

async function readFailedSlots(metaPath: string): Promise<Set<number>> {
  try {
    const raw = await readFile(metaPath, "utf8");
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return new Set(parsed.filter((v): v is number => typeof v === "number"));
  } catch {
    // Missing or unreadable sidecar; treat as no failed slots.
  }
  return new Set();
}

/**
 * Build (or reuse from disk cache) a single WebP sprite sheet packing all local
 * tile thumbnails for a genre or artist atlas so the browser fetches 1 compact
 * image (~250–700 KB) instead of hundreds of 150 KB JPEGs.
 */
export async function ensureAtlasSprite(
  kind: AtlasSpriteKind,
  entries: readonly { id: string; mediaPath: string | null }[],
  tileSize: number,
): Promise<BuiltAtlasSprite> {
  // Deduplicate by mediaPath so shared images only occupy one tile slot in the sheet.
  const uniquePaths: string[] = [];
  const pathToSlot = new Map<string, number>();
  const slots = new Map<string, number>();

  for (const entry of entries) {
    if (!entry.mediaPath) continue;
    let slot = pathToSlot.get(entry.mediaPath);
    if (slot === undefined) {
      slot = uniquePaths.length;
      pathToSlot.set(entry.mediaPath, slot);
      uniquePaths.push(entry.mediaPath);
    }
    slots.set(entry.id, slot);
  }

  if (!uniquePaths.length) {
    return { sprite: null, slots };
  }

  const hash = createHash("sha256");
  hash.update(`${SPRITE_VERSION}:${kind}:${tileSize}:`);
  for (const path of uniquePaths) {
    hash.update(path);
    hash.update(",");
  }
  const digest = hash.digest("hex").slice(0, 20);
  const fileName = `${kind}-${digest}.webp`;
  const cols = Math.ceil(Math.sqrt(uniquePaths.length));
  const rows = Math.ceil(uniquePaths.length / cols);
  const dir = atlasDirectory();
  const targetPath = resolve(dir, fileName);
  const metaPath = `${targetPath}.json`;
  const sprite: AtlasSpriteInfo = {
    url: `/api/media/atlas/${fileName}`,
    tileSize,
    cols,
  };

  try {
    await access(targetPath, constants.R_OK);
    const failedCache = (inflightSprites.albumlogAtlasFailedSlots ??= new Map());
    let failed = failedCache.get(fileName);
    if (!failed) {
      failed = await readFailedSlots(metaPath);
      failedCache.set(fileName, failed);
    }
    if (failed.size) {
      for (const [id, slot] of slots) {
        if (failed.has(slot)) slots.delete(id);
      }
    }
    return { sprite, slots };
  } catch {
    // Cache miss; generate below.
  }

  const inflight = (inflightSprites.albumlogAtlasSpritesInflight ??= new Map());
  const existing = inflight.get(fileName);
  if (existing) return existing;

  const task = (async (): Promise<BuiltAtlasSprite> => {
    const overlays: { input: Buffer; left: number; top: number }[] = [];
    const failedSlots = new Set<number>();
    const concurrency = 16;
    let cursor = 0;

    const worker = async () => {
      while (cursor < uniquePaths.length) {
        const slot = cursor++;
        const mediaPath = uniquePaths[slot];
        try {
          const img = await readImage(mediaPath);
          if (!img) {
            failedSlots.add(slot);
            continue;
          }
          const tile = await sharp(img.bytes)
            .rotate()
            .resize(tileSize, tileSize, { fit: "cover", position: "centre" })
            .png({ compressionLevel: 1 })
            .toBuffer();
          const col = slot % cols;
          const row = Math.floor(slot / cols);
          overlays.push({ input: tile, left: col * tileSize, top: row * tileSize });
        } catch {
          failedSlots.add(slot);
        }
      }
    };

    await Promise.all(Array.from({ length: Math.min(concurrency, uniquePaths.length) }, worker));

    if (!overlays.length) {
      return { sprite: null, slots: new Map() };
    }

    if (failedSlots.size) {
      for (const [id, slot] of slots) {
        if (failedSlots.has(slot)) slots.delete(id);
      }
    }

    const webp = await sharp({
      create: {
        width: cols * tileSize,
        height: rows * tileSize,
        channels: 4,
        background: { r: 0, g: 0, b: 0, alpha: 0 },
      },
    })
      .composite(overlays)
      .webp({ quality: 68, effort: 4 })
      .toBuffer();

    await mkdir(dir, { recursive: true });
    const tempPath = resolve(dir, `.${fileName}.${process.pid}.${Date.now()}.tmp`);
    await writeFile(tempPath, webp, { mode: 0o644 });
    await rename(tempPath, targetPath);
    const tempMeta = `${tempPath}.json`;
    await writeFile(tempMeta, JSON.stringify([...failedSlots]), { mode: 0o644 });
    await rename(tempMeta, metaPath);
    (inflightSprites.albumlogAtlasFailedSlots ??= new Map()).set(fileName, failedSlots);

    // Best-effort cleanup of stale sprite files for this kind so .atlas/ stays compact.
    try {
      const files = await readdir(dir);
      const prefix = `${kind}-`;
      await Promise.all(
        files
          .filter((name) => name.startsWith(prefix) && (name.endsWith(".webp") || name.endsWith(".webp.json"))
            && name !== fileName && name !== `${fileName}.json`)
          .map((name) => unlink(resolve(dir, name)).catch(() => undefined)),
      );
    } catch {
      // Ignore cleanup errors.
    }

    return { sprite, slots };
  })();

  inflight.set(fileName, task);
  try {
    return await task;
  } finally {
    inflight.delete(fileName);
  }
}
