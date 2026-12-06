import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";

import busboy from "busboy";

import { adminJson, requireAdminApi, requireSameOrigin } from "@/lib/auth";
import { CmsError } from "@/lib/cms-api";
import { maxImageBytes, storeImage } from "@/lib/media";

const maxBodyBytes = maxImageBytes + 64 * 1024;

async function readImageUpload(request: Request, contentType: string) {
  if (Number(request.headers.get("content-length")) > maxBodyBytes) {
    throw new CmsError("Request body too large.", 413);
  }
  if (!request.body) throw new CmsError("Invalid multipart body.");

  const parser = busboy({
    headers: { "content-type": contentType },
    // Busboy emits "limit" when the stream reaches fileSize.
    limits: { files: 1, fileSize: maxImageBytes + 1, fieldSize: 1 },
  });
  const invalidFile = () => new CmsError("Choose one image to upload.");
  const chunks: Buffer[] = [];
  let foundFile = false;
  let fileBytes = 0;
  let violation: CmsError | undefined;

  function rejectUpload(error: CmsError) {
    if (violation) return;
    violation = error;
    // Let Busboy finish the current callback before destroying its file stream.
    queueMicrotask(() => parser.destroy(error));
  }

  parser.on("file", (name, file) => {
    file.on("error", (error) => parser.destroy(error));
    if (name !== "file") {
      rejectUpload(invalidFile());
      file.resume();
      return;
    }
    foundFile = true;
    file.on("data", (chunk: Buffer) => {
      fileBytes += chunk.length;
      if (fileBytes <= maxImageBytes) chunks.push(chunk);
    });
    file.on("limit", () => rejectUpload(new CmsError("Images must be 8 MiB or smaller.", 413)));
  });
  parser.on("filesLimit", () => rejectUpload(invalidFile()));
  parser.on("field", (name) => {
    if (name === "file") rejectUpload(invalidFile());
  });

  let bodyBytes = 0;
  const bodyLimit = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bodyBytes += chunk.length;
      if (bodyBytes > maxBodyBytes) callback(new CmsError("Request body too large.", 413));
      else callback(null, chunk);
    },
  });
  try {
    await pipeline(Readable.fromWeb(request.body as NodeReadableStream<Uint8Array>), bodyLimit, parser);
  } catch (error) {
    throw violation ?? error;
  }
  if (violation) throw violation;
  if (!foundFile) throw invalidFile();
  return Buffer.concat(chunks, fileBytes);
}

export async function POST(request: Request) {
  const blocked = (await requireAdminApi()) ?? requireSameOrigin(request);
  if (blocked) return blocked;

  const type = request.headers.get("content-type") ?? "";
  if (!/^multipart\/form-data\s*;/i.test(type)) {
    return adminJson({ error: "Content-Type must be multipart/form-data." }, 415);
  }

  let bytes: Buffer;
  try {
    bytes = await readImageUpload(request, type);
  } catch (error) {
    if (error instanceof CmsError) return adminJson({ error: error.message }, error.status);
    return adminJson({ error: "Invalid multipart body." }, 400);
  }

  const stored = await storeImage(bytes);
  return stored ? adminJson(stored, 201) : adminJson({ error: "Choose a JPEG, PNG, or WebP image." }, 400);
}
