import { getPublicArtists } from "@/lib/public-discovery";

export async function GET() {
  return Response.json({ artists: await getPublicArtists() });
}
