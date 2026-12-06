import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import { isMediaPath, mediaType } from "@/lib/media-path";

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
