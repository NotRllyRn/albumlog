import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";

import busboy from "busboy";

import { CmsError } from "@/lib/cms-api";
import { maxImageBytes } from "@/lib/media";

const maxPhotos = 4;
const maxBodyBytes = 24 * 1024 * 1024;

export async function readVinylPhotoUploads(request: Request, contentType: string): Promise<Buffer[]> {
  if (Number(request.headers.get("content-length")) > maxBodyBytes) {
    throw new CmsError("Upload exceeds 24 MiB total.", 413);
  }
  if (!request.body) throw new CmsError("Invalid multipart body.", 400);

  const parser = busboy({
    headers: { "content-type": contentType },
    limits: { files: maxPhotos, fileSize: maxImageBytes + 1, fields: 4, fieldSize: 1024 },
  });

  const files: Buffer[] = [];
  let violation: CmsError | undefined;
  function rejectUpload(error: CmsError) {
    if (violation) return;
    violation = error;
    queueMicrotask(() => parser.destroy(error));
  }

  parser.on("file", (name, file) => {
    file.on("error", (error) => parser.destroy(error));
    if (name !== "photos" && name !== "file") {
      rejectUpload(new CmsError("Unexpected upload field.", 400));
      file.resume();
      return;
    }
    const chunks: Buffer[] = [];
    let fileBytes = 0;
    file.on("data", (chunk: Buffer) => {
      fileBytes += chunk.length;
      if (fileBytes <= maxImageBytes) chunks.push(chunk);
    });
    file.on("limit", () => rejectUpload(new CmsError("Each photo must be 8 MiB or smaller.", 413)));
    file.on("end", () => {
      if (!violation && fileBytes > 0) files.push(Buffer.concat(chunks, fileBytes));
    });
  });
  parser.on("filesLimit", () => rejectUpload(new CmsError(`Upload up to ${maxPhotos} photos at once.`, 400)));

  let bodyBytes = 0;
  const bodyLimit = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bodyBytes += chunk.length;
      if (bodyBytes > maxBodyBytes) callback(new CmsError("Upload exceeds 24 MiB total.", 413));
      else callback(null, chunk);
    },
  });

  try {
    await pipeline(Readable.fromWeb(request.body as NodeReadableStream<Uint8Array>), bodyLimit, parser);
  } catch (error) {
    throw violation ?? error;
  }
  if (violation) throw violation;
  if (!files.length) throw new CmsError("Select at least one sleeve photo.", 400);
  return files;
}
