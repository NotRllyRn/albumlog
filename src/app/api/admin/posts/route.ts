import { cmsResponse, guardCms, readCmsInput } from "@/lib/cms-api";
import { getPosts, newPostInput, savePost } from "@/lib/lists-posts";

export async function GET(request: Request) {
  const blocked = await guardCms(request);
  if (blocked) return blocked;

  return cmsResponse(async () => ({ posts: await getPosts(false) }));
}

export async function POST(request: Request) {
  const blocked = await guardCms(request, "json");
  if (blocked) return blocked;

  const body = await readCmsInput(request, newPostInput);
  if (!body.ok) return body.response;
  return cmsResponse(async () => ({ post: await savePost(body.data) }), 201);
}
