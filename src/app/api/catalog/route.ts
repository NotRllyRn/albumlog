import { getPublicCatalog, parseCatalogQuery } from "@/lib/public-catalog";

export async function GET(request: Request) {
  const query = parseCatalogQuery(new URL(request.url).searchParams);
  if (!query.success) return Response.json({ error: "Invalid catalog filters or pagination." }, { status: 400 });
  return Response.json(await getPublicCatalog(query.data));
}
