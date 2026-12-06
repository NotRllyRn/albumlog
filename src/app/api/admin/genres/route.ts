import { listGenres, saveGenre } from "@/lib/admin-cms";
import { cmsResponse, guardCms, readCmsInput } from "@/lib/cms-api";
import { newGenreInput } from "@/lib/cms-input";

export async function GET(request: Request) {
  const blocked = await guardCms(request);
  if (blocked) return blocked;

  return cmsResponse(async () => ({ genres: await listGenres() }));
}

export async function POST(request: Request) {
  const blocked = await guardCms(request, "json");
  if (blocked) return blocked;

  const body = await readCmsInput(request, newGenreInput);
  if (!body.ok) return body.response;
  return cmsResponse(async () => ({ genre: await saveGenre(body.data) }), 201);
}
