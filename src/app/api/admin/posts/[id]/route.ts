import { isRecordId } from "@/lib/admin-dashboard";
import { adminJson } from "@/lib/auth";
import { cmsResponse, guardCms, invalidId, readCmsInput, type IdContext } from "@/lib/cms-api";
import { deletePost, getPost, patchPostInput, savePost } from "@/lib/lists-posts";

export async function GET(request: Request, { params }: IdContext) {
  const blocked = await guardCms(request);
  if (blocked) return blocked;

  const { id } = await params;
  if (!isRecordId(id)) return invalidId("post");

  const post = await getPost(id);
  return post ? adminJson({ post }) : adminJson({ error: "Post not found." }, 404);
}

export async function PATCH(request: Request, { params }: IdContext) {
  const blocked = await guardCms(request, "json");
  if (blocked) return blocked;

  const { id } = await params;
  if (!isRecordId(id)) return invalidId("post");

  const body = await readCmsInput(request, patchPostInput);
  if (!body.ok) return body.response;
  return cmsResponse(async () => ({ post: await savePost(body.data, id) }));
}

export async function DELETE(request: Request, { params }: IdContext) {
  const blocked = await guardCms(request, "write");
  if (blocked) return blocked;

  const { id } = await params;
  if (!isRecordId(id)) return invalidId("post");

  return cmsResponse(() => deletePost(id));
}
