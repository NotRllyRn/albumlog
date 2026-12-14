import { z } from "zod";

import { getDatabase } from "@/db";
import { adminJson } from "@/lib/auth";
import { cmsResponse, guardCms, readCmsInput } from "@/lib/cms-api";
import { discogsConfigured, getDiscogsRelease } from "@/lib/enrichment/discogs";
import { findExistingCatalogMatches } from "@/lib/vinyl";

const releaseInput = z.strictObject({
  discogsId: z.string().trim().regex(/^\d+$/, "Invalid Discogs release ID."),
});

export async function POST(request: Request) {
  const blocked = await guardCms(request, "json");
  if (blocked) return blocked;
  if (!discogsConfigured()) {
    return adminJson({ error: "Discogs credentials are not configured." }, 503);
  }

  const body = await readCmsInput(request, releaseInput);
  if (!body.ok) return body.response;

  return cmsResponse(async () => {
    const release = await getDiscogsRelease(body.data.discogsId);
    if (!release) return { release: null, existingMatch: null };
    const { db } = getDatabase();
    const matches = await findExistingCatalogMatches(db, [{
      key: release.discogsId,
      discogsId: release.discogsId,
      title: release.title,
      artists: release.artists,
    }]);
    return {
      release,
      existingMatch: matches.get(release.discogsId) ?? null,
    };
  });
}
