import { getList } from "@/lib/lists-posts";

export async function GET(_request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const list = !slug.includes("\0") && await getList({ slug });
  return list ? Response.json(list) : Response.json({ error: "List not found." }, { status: 404 });
}
