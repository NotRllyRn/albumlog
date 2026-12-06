import { cmsResponse, guardCms, readCmsInput } from "@/lib/cms-api";
import { getLists, newListInput, saveList } from "@/lib/lists-posts";

export async function GET(request: Request) {
  const blocked = await guardCms(request);
  if (blocked) return blocked;

  return cmsResponse(async () => ({ lists: await getLists(false) }));
}

export async function POST(request: Request) {
  const blocked = await guardCms(request, "json");
  if (blocked) return blocked;

  const body = await readCmsInput(request, newListInput);
  if (!body.ok) return body.response;
  return cmsResponse(async () => ({ list: await saveList(body.data) }), 201);
}
