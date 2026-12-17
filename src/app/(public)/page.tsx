import { cookies } from "next/headers";

import { Catalog } from "@/components/public/catalog";
import { HomeHero } from "@/components/public/home-hero";
import { toJson } from "@/components/public/types";
import { catalogPageSize, emptyFilters, filtersFromParams, filtersToParams } from "@/lib/catalog-filters";
import { hashVisitorToken, visitorCookie } from "@/lib/likes";
import { getInitialCatalogFacets, getPublicAlbum, getPublicCatalog, parseCatalogQuery } from "@/lib/public-catalog";
import { getHomeHeroStats } from "@/lib/stats";

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

function toSearchParams(raw: Awaited<SearchParams>) {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(raw)) {
    for (const item of [value ?? []].flat()) params.append(name, item);
  }
  return params;
}

export default async function CatalogPage({ searchParams }: { searchParams: SearchParams }) {
  const params = toSearchParams(await searchParams);
  let filters = filtersFromParams(params);
  const limit = String(catalogPageSize);
  let query = parseCatalogQuery(new URLSearchParams([...filtersToParams(filters), ["limit", limit]]));
  if (!query.success) {
    // A hand-edited URL with an impossible range falls back to the full crate.
    filters = emptyFilters;
    query = parseCatalogQuery(new URLSearchParams({ limit }));
  }

  const slug = params.get("album");
  const visitorHash = hashVisitorToken((await cookies()).get(visitorCookie)?.value);
  const [page, facets, album, stats] = await Promise.all([
    getPublicCatalog(query.data!),
    getInitialCatalogFacets(filters.artist, filters.genre),
    slug && slug.length <= 255 && !slug.includes("\0") ? getPublicAlbum(slug, visitorHash) : null,
    getHomeHeroStats(),
  ]);

  return (
    <>
      <HomeHero stats={toJson(stats)} />
      <Catalog
        initialFilters={filters} initialPage={toJson(page)} facets={toJson(facets)} initialAlbum={album ? toJson(album) : null}
      />
    </>
  );
}
