import { listArtists, saveArtist } from "@/lib/admin-cms";
import { cmsResponse, guardCms, readCmsInput } from "@/lib/cms-api";
import { newArtistInput } from "@/lib/cms-input";

export async function GET(request: Request) {
  const blocked = await guardCms(request);
  if (blocked) return blocked;

  return cmsResponse(async () => ({ artists: await listArtists() }));
}

export async function POST(request: Request) {
  const blocked = await guardCms(request, "json");
  if (blocked) return blocked;

  const body = await readCmsInput(request, newArtistInput);
  if (!body.ok) return body.response;
  return cmsResponse(async () => ({ artist: await saveArtist(body.data) }), 201);
}
