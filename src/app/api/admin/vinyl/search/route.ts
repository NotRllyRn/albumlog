import { z } from "zod";

import { getDatabase } from "@/db";
import { adminJson } from "@/lib/auth";
import { cmsResponse, guardCms, readCmsInput } from "@/lib/cms-api";
import { discogsConfigured, searchVinylReleases } from "@/lib/enrichment/discogs";
import { attachCatalogMatches } from "@/lib/vinyl";

const searchInput = z.strictObject({
  query: z.string().trim().max(300).optional(),
  artist: z.string().trim().max(255).optional(),
  title: z.string().trim().max(300).optional(),
  catno: z.string().trim().max(64).optional(),
  barcode: z.string().trim().max(64).optional(),
  discogsId: z.string().trim().max(64).optional(),
  vinylOnly: z.boolean().optional().default(true),
}).refine(
  (v) => Boolean(v.query || v.artist || v.title || v.catno || v.barcode || v.discogsId),
  { message: "Enter an album, artist, catalog number, barcode, or Discogs URL." },
);

export async function POST(request: Request) {
  const blocked = await guardCms(request, "json");
  if (blocked) return blocked;
  if (!discogsConfigured()) {
    return adminJson({ error: "Discogs credentials are not configured." }, 503);
  }

  const body = await readCmsInput(request, searchInput);
  if (!body.ok) return body.response;

  return cmsResponse(async () => {
    const candidates = await searchVinylReleases(body.data);
    const { db } = getDatabase();
    return { candidates: await attachCatalogMatches(db, candidates) };
  });
}
