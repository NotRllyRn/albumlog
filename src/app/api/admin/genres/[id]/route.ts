import { deleteGenre, saveGenre } from "@/lib/admin-cms";
import { isRecordId } from "@/lib/admin-dashboard";
import { cmsResponse, guardCms, invalidId, readCmsInput, type IdContext } from "@/lib/cms-api";
import { patchGenreInput } from "@/lib/cms-input";

export async function PATCH(request: Request, { params }: IdContext) {
  const blocked = await guardCms(request, "json");
  if (blocked) return blocked;

  const { id } = await params;
  if (!isRecordId(id)) return invalidId("genre");

  const body = await readCmsInput(request, patchGenreInput);
  if (!body.ok) return body.response;
  return cmsResponse(async () => ({ genre: await saveGenre(body.data, id) }));
}

export async function DELETE(request: Request, { params }: IdContext) {
  const blocked = await guardCms(request, "write");
  if (blocked) return blocked;

  const { id } = await params;
  if (!isRecordId(id)) return invalidId("genre");

  return cmsResponse(async () => {
    await deleteGenre(id);
    return { deleted: true };
  });
}
