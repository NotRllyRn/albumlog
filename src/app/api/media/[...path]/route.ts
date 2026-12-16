import { readImage, readImageThumbnail } from "@/lib/media";
import { parseThumbnailWidth } from "@/lib/media-path";

export async function GET(request: Request, { params }: { params: Promise<{ path: string[] }> }) {
  const { path } = await params;
  const rawWidth = new URL(request.url).searchParams.get("w");
  let image;
  if (rawWidth !== null) {
    const width = parseThumbnailWidth(rawWidth);
    if (!width) return new Response(null, { status: 400 });
    image = await readImageThumbnail(path.join("/"), width);
  } else {
    image = await readImage(path.join("/"));
  }
  if (!image) return new Response(null, { status: 404 });

  return new Response(new Uint8Array(image.bytes), {
    headers: {
      "Cache-Control": "public, max-age=31536000, immutable",
      "Content-Type": image.type,
      "X-Content-Type-Options": "nosniff",
    },
  });
}
