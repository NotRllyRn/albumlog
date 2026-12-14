import { z } from "zod";

import { getDatabase } from "@/db";
import { isRecordId } from "@/lib/admin-dashboard";
import { adminJson, requireAdminApi, requireSameOrigin } from "@/lib/auth";
import { CmsError, cmsResponse, guardCms, readCmsInput } from "@/lib/cms-api";
import { isMediaPath } from "@/lib/media-path";
import { addAlbumVinylPhotos, removeAlbumVinylPhoto } from "@/lib/vinyl";
import { readVinylPhotoUploads } from "@/lib/vinyl-upload";

const deletePhotoInput = z.strictObject({
  path: z.string().refine(isMediaPath, "Invalid photo path."),
});

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const blocked = (await requireAdminApi()) ?? requireSameOrigin(request);
  if (blocked) return blocked;

  const { id } = await params;
  if (!isRecordId(id)) return adminJson({ error: "Invalid album ID." }, 400);

  const contentType = request.headers.get("content-type") ?? "";
  if (!/^multipart\/form-data\s*;/i.test(contentType)) {
    return adminJson({ error: "Content-Type must be multipart/form-data." }, 415);
  }

  let photos: Buffer[];
  try {
    photos = await readVinylPhotoUploads(request, contentType);
  } catch (error) {
    if (error instanceof CmsError) return adminJson({ error: error.message }, error.status);
    return adminJson({ error: "Invalid photo upload." }, 400);
  }

  return cmsResponse(async () => {
    const { db } = getDatabase();
    const vinylPhotos = await addAlbumVinylPhotos(db, id, photos);
    return { vinylPhotos };
  }, 201);
}

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const blocked = await guardCms(request, "json");
  if (blocked) return blocked;

  const { id } = await params;
  if (!isRecordId(id)) return adminJson({ error: "Invalid album ID." }, 400);

  const body = await readCmsInput(request, deletePhotoInput);
  if (!body.ok) return body.response;

  return cmsResponse(async () => {
    const { db } = getDatabase();
    const vinylPhotos = await removeAlbumVinylPhoto(db, id, body.data.path);
    return { vinylPhotos };
  });
}
