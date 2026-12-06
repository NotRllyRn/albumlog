import { z } from "zod";

import { getDatabase } from "@/db";
import { getAlbum } from "@/lib/admin-cms";
import { isRecordId } from "@/lib/admin-dashboard";
import { adminJson, readBoundedJson, requireJsonContentType } from "@/lib/auth";
import { guardCms, invalidId, type IdContext } from "@/lib/cms-api";
import { AlbumNotFound } from "@/lib/enrichment/catalog";
import { enrichAlbum } from "@/lib/enrichment/pipeline";

const input = z.strictObject({ includeFallbacks: z.boolean().optional() });

export async function POST(request: Request, { params }: IdContext) {
  const blocked = await guardCms(request, "write");
  if (blocked) return blocked;

  const { id } = await params;
  if (!isRecordId(id)) return invalidId("album");

  let options = {};
  if (request.body) {
    const wrongType = requireJsonContentType(request);
    if (wrongType) return wrongType;
    const parsed = await readBoundedJson(request);
    if (!parsed.ok) return parsed.response;
    const result = input.safeParse(parsed.data);
    if (!result.success) return adminJson({ error: "Expected optional boolean includeFallbacks." }, 400);
    options = result.data;
  }

  try {
    const result = await enrichAlbum(getDatabase().db, id, options);
    const album = await getAlbum(id);
    if (!album) throw new AlbumNotFound();
    return adminJson({ ...result, album });
  } catch (error) {
    if (error instanceof AlbumNotFound) return adminJson({ error: error.message }, 404);
    throw error;
  }
}
