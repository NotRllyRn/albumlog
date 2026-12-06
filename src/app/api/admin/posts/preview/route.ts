import { z } from "zod";

import { cmsResponse, guardCms, readCmsInput } from "@/lib/cms-api";
import { getPostPreviewAlbums } from "@/lib/lists-posts";

import { albumSlugPattern } from "@/lib/post-embeds";

const previewInput = z.strictObject({ slugs: z.array(z.string().max(255).regex(albumSlugPattern)).max(20_000) });

export async function POST(request: Request) {
  const blocked = await guardCms(request, "json");
  if (blocked) return blocked;
  const body = await readCmsInput(request, previewInput);
  if (!body.ok) return body.response;
  return cmsResponse(async () => ({ albums: await getPostPreviewAlbums(body.data.slugs) }));
}
