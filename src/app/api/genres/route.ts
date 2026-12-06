import { getPublicGenres } from "@/lib/public-discovery";

export async function GET() {
  return Response.json({ genres: await getPublicGenres() });
}
