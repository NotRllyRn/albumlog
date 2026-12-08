import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { resolve } from "node:path";
import { Readable } from "node:stream";

import { previewFilename } from "@/lib/preview-url";

function byteRange(header: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header);
  if (!match || (!match[1] && !match[2]) || size === 0) return null;

  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return start <= end ? { start, end } : null;
}

export async function GET(request: Request, { params }: { params: Promise<{ file: string }> }) {
  const { file } = await params;
  if (!previewFilename.test(file)) return new Response(null, { status: 404 });

  const directory = resolve(/* turbopackIgnore: true */ process.env.PREVIEWS_DIR || "/data/previews");
  const path = resolve(directory, file);
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error) => {
    if (["ENOENT", "ENOTDIR", "ELOOP", "EACCES", "ENXIO"].includes(error.code)) return null;
    throw error;
  });
  if (!handle) return new Response(null, { status: 404 });

  let streaming = false;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || !stat.size) return new Response(null, { status: 404 });

    const headers = new Headers({
      "Accept-Ranges": "bytes",
      "Content-Type": "audio/webm; codecs=opus",
      "X-Content-Type-Options": "nosniff",
    });
    const requested = request.method === "GET" ? request.headers.get("range") : null;
    const range = requested === null ? null : byteRange(requested, stat.size);
    if (requested !== null && !range) {
      headers.set("Content-Range", `bytes */${stat.size}`);
      return new Response(null, { status: 416, headers });
    }

    headers.set("Cache-Control", "public, max-age=31536000, immutable");
    headers.set("Content-Length", String(range ? range.end - range.start + 1 : stat.size));
    if (range) headers.set("Content-Range", `bytes ${range.start}-${range.end}/${stat.size}`);
    if (request.method === "HEAD") return new Response(null, { headers });
    const stream = handle.createReadStream(range ?? undefined);
    streaming = true;
    return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, { status: range ? 206 : 200, headers });
  } finally {
    if (!streaming) await handle.close();
  }
}
