import { getVisitorHash } from "@/lib/likes";
import { getPublicPost } from "@/lib/lists-posts";

export async function GET(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const post = !slug.includes("\0") && await getPublicPost(slug, getVisitorHash(request));
  const headers = { "Cache-Control": "private, no-store" };
  return post ? Response.json(post, { headers }) :
    Response.json({ error: "Post not found." }, { status: 404, headers });
}
