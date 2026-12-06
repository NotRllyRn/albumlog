import { getVisitorHash } from "@/lib/likes";
import { getPublicAlbum } from "@/lib/public-catalog";

export async function GET(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const album = !slug.includes("\0") && await getPublicAlbum(slug, getVisitorHash(request));
  const headers = { "Cache-Control": "private, no-store" };
  return album ? Response.json(album, { headers }) :
    Response.json({ error: "Album not found." }, { status: 404, headers });
}
