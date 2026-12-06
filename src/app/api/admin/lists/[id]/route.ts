import { isRecordId } from "@/lib/admin-dashboard";
import { adminJson } from "@/lib/auth";
import { cmsResponse, guardCms, invalidId, readCmsInput, type IdContext } from "@/lib/cms-api";
import { deleteList, getList, patchListInput, saveList } from "@/lib/lists-posts";

export async function GET(request: Request, { params }: IdContext) {
  const blocked = await guardCms(request);
  if (blocked) return blocked;

  const { id } = await params;
  if (!isRecordId(id)) return invalidId("list");

  const list = await getList({ id });
  return list ? adminJson({ list }) : adminJson({ error: "List not found." }, 404);
}

export async function PATCH(request: Request, { params }: IdContext) {
  const blocked = await guardCms(request, "json");
  if (blocked) return blocked;

  const { id } = await params;
  if (!isRecordId(id)) return invalidId("list");

  const body = await readCmsInput(request, patchListInput);
  if (!body.ok) return body.response;
  return cmsResponse(async () => ({ list: await saveList(body.data, id) }));
}

export async function DELETE(request: Request, { params }: IdContext) {
  const blocked = await guardCms(request, "write");
  if (blocked) return blocked;

  const { id } = await params;
  if (!isRecordId(id)) return invalidId("list");

  return cmsResponse(() => deleteList(id));
}
