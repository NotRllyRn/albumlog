import { getPublicArtists, getPublicArtistsMap } from "@/lib/public-discovery";

export async function GET(request?: Request) {
  const view = request ? new URL(request.url).searchParams.get("view") : null;
  if (view === "map") {
    return Response.json(await getPublicArtistsMap(), {
      headers: { "Cache-Control": "private, max-age=60" },
    });
  }
  return Response.json({ artists: await getPublicArtists() });
}
