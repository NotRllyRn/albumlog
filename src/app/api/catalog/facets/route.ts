import { getCatalogFacets } from "@/lib/public-catalog";

export async function GET(request?: Request) {
  const lean = request ? new URL(request.url).searchParams.get("lean") === "1" : false;
  const facets = await getCatalogFacets();
  if (lean) {
    return Response.json({
      artists: facets.artists.map(({ slug, name }) => ({ slug, name })),
      genres: facets.genres.map(({ slug, name }) => ({ slug, name })),
      releaseTypes: facets.releaseTypes,
    }, { headers: { "Cache-Control": "no-store" } });
  }
  return Response.json(facets);
}
