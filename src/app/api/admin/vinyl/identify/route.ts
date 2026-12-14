import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";

import busboy from "busboy";

import { getDatabase } from "@/db";
import { adminJson, requireAdminApi, requireSameOrigin } from "@/lib/auth";
import { CmsError } from "@/lib/cms-api";
import { discogsConfigured } from "@/lib/enrichment/discogs";
import {
  findVinylCandidatesForExtraction,
  getVinylVisionConfig,
  identifyVinylFromImages,
} from "@/lib/enrichment/vinyl-vision";
import { maxImageBytes } from "@/lib/media";
import { attachCatalogMatches } from "@/lib/vinyl";

const maxPhotos = 4;
const maxBodyBytes = 24 * 1024 * 1024;

async function readPhotoUploads(request: Request, contentType: string): Promise<Buffer[]> {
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

export async function POST(request: Request) {
  const blocked = (await requireAdminApi()) ?? requireSameOrigin(request);
  if (blocked) return blocked;

  if (!getVinylVisionConfig().configured) {
    return adminJson({
      error: "Vinyl sleeve vision is not configured. Set VINYL_VISION_BASE_URL and VINYL_VISION_API_KEY.",
    }, 503);
  }
  if (!discogsConfigured()) {
    return adminJson({ error: "Discogs credentials are not configured." }, 503);
  }

  const contentType = request.headers.get("content-type") ?? "";
  if (!/^multipart\/form-data\s*;/i.test(contentType)) {
    return adminJson({ error: "Content-Type must be multipart/form-data." }, 415);
  }

  let photos: Buffer[];
  try {
    photos = await readPhotoUploads(request, contentType);
  } catch (error) {
    if (error instanceof CmsError) return adminJson({ error: error.message }, error.status);
    return adminJson({ error: "Invalid photo upload." }, 400);
  }

  try {
    const extracted = await identifyVinylFromImages(photos);
    const candidates = await findVinylCandidatesForExtraction(extracted);
    const { db } = getDatabase();
    return adminJson({
      extracted,
      candidates: await attachCatalogMatches(db, candidates),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not identify vinyl sleeve.";
    return adminJson({ error: message }, 502);
  }
}
