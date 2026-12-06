import { getPosts } from "@/lib/lists-posts";

export async function GET() {
  return Response.json({ posts: await getPosts(true) });
}
