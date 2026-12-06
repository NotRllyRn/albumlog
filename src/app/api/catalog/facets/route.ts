import { getCatalogFacets } from "@/lib/public-catalog";

export async function GET() {
  return Response.json(await getCatalogFacets());
}
