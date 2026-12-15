import { isValidAtlasSpriteName, readAtlasSpriteFile } from "@/lib/atlas-sprite";

export async function GET(_request: Request, { params }: { params: Promise<{ name: string }> }) {
  const { name } = await params;
  if (!isValidAtlasSpriteName(name)) return new Response(null, { status: 404 });
  const bytes = await readAtlasSpriteFile(name);
  if (!bytes) return new Response(null, { status: 404 });

  return new Response(new Uint8Array(bytes), {
    headers: {
      "Cache-Control": "public, max-age=31536000, immutable",
      "Content-Type": "image/webp",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
