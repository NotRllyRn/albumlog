import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readFile, rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import sharp from "sharp";

import { isMediaPath, mediaType, type ThumbnailWidth } from "@/lib/media-path";

export const maxImageBytes = 8 * 1024 * 1024;

export function imageExtension(bytes: Buffer) {
  if (bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return ".jpg";
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return ".png";
  if (bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP" &&
      ["VP8 ", "VP8L", "VP8X"].includes(bytes.toString("latin1", 12, 16))) return ".webp";
  return null;
}

function mediaDirectory() {
  // The media volume is provided at runtime and is outside the standalone bundle.
  return resolve(/* turbopackIgnore: true */ process.env.MEDIA_DIR || "./data/media");
}

export async function storeImage(bytes: Buffer) {
  const extension = imageExtension(bytes);
  if (!extension || bytes.length > maxImageBytes) return null;

  const path = randomUUID() + extension;
  const directory = mediaDirectory();
  await mkdir(directory, { recursive: true });
  await writeFile(resolve(directory, path), bytes, { flag: "wx", mode: 0o644 });
  return { path, url: `/api/media/${path}` };
}

export async function readImage(path: string) {
  if (!isMediaPath(path)) return null;
  try {
    const target = resolve(mediaDirectory(), path);
    const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > maxImageBytes) return null;
      const bytes = Buffer.alloc(stat.size);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) return null;
        offset += bytesRead;
      }
      const extension = imageExtension(bytes);
      return extension ? { bytes, type: mediaType(extension)! } : null;
    } finally {
      await file.close();
    }
  } catch (error) {
    if (error && typeof error === "object" && "code" in error &&
      ["ENOENT", "ENOTDIR", "ELOOP"].includes(String(error.code))) return null;
    throw error;
  }
}

const thumbCacheState = globalThis as typeof globalThis & {
  albumlogThumbsInflight?: Map<string, Promise<{ bytes: Buffer; type: string } | null>>;
};

export async function readImageThumbnail(path: string, width: ThumbnailWidth) {
  if (!isMediaPath(path)) return null;
  const key = `${width}:${path}`;
  const hash = createHash("sha256").update(path).digest("hex").slice(0, 24);
  const thumbDir = resolve(mediaDirectory(), ".thumbs", String(width));
  const thumbPath = resolve(thumbDir, `${hash}.webp`);

  try {
    const cached = await readFile(thumbPath);
    return { bytes: cached, type: "image/webp" };
  } catch (error) {
    if (!error || typeof error !== "object" || !("code" in error) || !["ENOENT", "ENOTDIR"].includes(String(error.code))) {
      throw error;
    }
  }

  const inflight = (thumbCacheState.albumlogThumbsInflight ??= new Map());
  const existing = inflight.get(key);
  if (existing) return existing;

  const task = (async () => {
    const original = await readImage(path);
    if (!original) return null;
    try {
      const bytes = await sharp(original.bytes)
        .rotate()
        .resize(width, width, { fit: "cover", position: "centre", withoutEnlargement: true })
        .webp({ quality: 76, effort: 3 })
        .toBuffer();
      await mkdir(thumbDir, { recursive: true });
      const tempPath = resolve(thumbDir, `.${hash}.${process.pid}.${Date.now()}.tmp`);
      await writeFile(tempPath, bytes, { mode: 0o644 });
      await rename(tempPath, thumbPath);
      return { bytes, type: "image/webp" };
    } catch {
      return original;
    }
  })();

  inflight.set(key, task);
  try {
    return await task;
  } finally {
    inflight.delete(key);
  }
}
