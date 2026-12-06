import { listAlbums, saveAlbum } from "@/lib/admin-cms";
import { adminJson } from "@/lib/auth";
import { cmsResponse, guardCms, readCmsInput } from "@/lib/cms-api";
import { albumQuery, newAlbumInput } from "@/lib/cms-input";

export async function GET(request: Request) {
  const blocked = await guardCms(request);
  if (blocked) return blocked;

  const query = albumQuery.safeParse(Object.fromEntries(new URL(request.url).searchParams));
  if (!query.success) return adminJson({ error: "Invalid search filters or pagination." }, 400);
  return cmsResponse(() => listAlbums(query.data));
}

export async function POST(request: Request) {
  const blocked = await guardCms(request, "json");
  if (blocked) return blocked;

  const body = await readCmsInput(request, newAlbumInput);
  if (!body.ok) return body.response;
  return cmsResponse(async () => ({ album: await saveAlbum(body.data) }), 201);
}
