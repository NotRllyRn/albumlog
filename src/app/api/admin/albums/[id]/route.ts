import { deleteAlbum, getAlbum, saveAlbum } from "@/lib/admin-cms";
import { isRecordId } from "@/lib/admin-dashboard";
import { adminJson } from "@/lib/auth";
import { cmsResponse, guardCms, invalidId, readCmsInput, type IdContext } from "@/lib/cms-api";
import { patchAlbumInput } from "@/lib/cms-input";

export async function GET(request: Request, { params }: IdContext) {
  const blocked = await guardCms(request);
  if (blocked) return blocked;

  const { id } = await params;
  if (!isRecordId(id)) return invalidId("album");

  const album = await getAlbum(id);
  return album ? adminJson({ album }) : adminJson({ error: "Album not found." }, 404);
}

export async function PATCH(request: Request, { params }: IdContext) {
  const blocked = await guardCms(request, "json");
  if (blocked) return blocked;

  const { id } = await params;
  if (!isRecordId(id)) return invalidId("album");

  const body = await readCmsInput(request, patchAlbumInput);
  if (!body.ok) return body.response;
  return cmsResponse(async () => ({ album: await saveAlbum(body.data, id) }));
}

export async function DELETE(request: Request, { params }: IdContext) {
  const blocked = await guardCms(request, "write");
  if (blocked) return blocked;

  const { id } = await params;
  if (!isRecordId(id)) return invalidId("album");

  return cmsResponse(async () => {
    await deleteAlbum(id);
    return { deleted: true };
  });
}
