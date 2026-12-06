import { deleteArtist, getArtist, saveArtist } from "@/lib/admin-cms";
import { isRecordId } from "@/lib/admin-dashboard";
import { adminJson } from "@/lib/auth";
import { cmsResponse, guardCms, invalidId, readCmsInput, type IdContext } from "@/lib/cms-api";
import { patchArtistInput } from "@/lib/cms-input";

export async function GET(request: Request, { params }: IdContext) {
  const blocked = await guardCms(request);
  if (blocked) return blocked;

  const { id } = await params;
  if (!isRecordId(id)) return invalidId("artist");

  const artist = await getArtist(id);
  return artist ? adminJson({ artist }) : adminJson({ error: "Artist not found." }, 404);
}

export async function PATCH(request: Request, { params }: IdContext) {
  const blocked = await guardCms(request, "json");
  if (blocked) return blocked;

  const { id } = await params;
  if (!isRecordId(id)) return invalidId("artist");

  const body = await readCmsInput(request, patchArtistInput);
  if (!body.ok) return body.response;
  return cmsResponse(async () => ({ artist: await saveArtist(body.data, id) }));
}

export async function DELETE(request: Request, { params }: IdContext) {
  const blocked = await guardCms(request, "write");
  if (blocked) return blocked;

  const { id } = await params;
  if (!isRecordId(id)) return invalidId("artist");

  return cmsResponse(async () => {
    await deleteArtist(id);
    return { deleted: true };
  });
}
