import { readImage } from "@/lib/media";

export async function GET(_request: Request, { params }: { params: Promise<{ path: string[] }> }) {
  const { path } = await params;
  const image = await readImage(path.join("/"));
  if (!image) return new Response(null, { status: 404 });

  return new Response(new Uint8Array(image.bytes), {
    headers: {
      "Cache-Control": "public, max-age=31536000, immutable",
      "Content-Type": image.type,
      "X-Content-Type-Options": "nosniff",
    },
  });
}
