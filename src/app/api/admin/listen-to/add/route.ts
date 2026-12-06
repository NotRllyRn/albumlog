import { cmsResponse, guardCms, readCmsInput } from "@/lib/cms-api";
import { addDiscoveryAlbum, discoveryAddInput } from "@/lib/discovery-add";

export async function POST(request: Request) {
  const blocked = await guardCms(request, "json");
  if (blocked) return blocked;

  const body = await readCmsInput(request, discoveryAddInput);
  if (!body.ok) return body.response;
  return cmsResponse(() => addDiscoveryAlbum(body.data));
}
