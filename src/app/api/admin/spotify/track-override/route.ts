import { z } from "zod";

import { getDatabase } from "@/db";
import { adminJson, requireAdminApi, requireSameOrigin } from "@/lib/auth";
import { readCmsInput } from "@/lib/cms-api";
import { notifyAlbumPendingReview } from "@/lib/discord";
import { getSpotifyClient, isSpotifyError } from "@/lib/spotify";
import { overridePublishCurrent, overrideStartTracking } from "@/lib/tracker";

const input = z.strictObject({
  action: z.enum(["start_tracking", "publish"]),
});

export async function POST(request: Request) {
  const blocked = (await requireAdminApi()) ?? requireSameOrigin(request);
  if (blocked) return blocked;

  const parsed = await readCmsInput(request, input);
  if (!parsed.ok) return parsed.response;

  const { db } = getDatabase();
  const spotify = getSpotifyClient();
  try {
    if (parsed.data.action === "start_tracking") {
      const result = await overrideStartTracking(db, spotify, notifyAlbumPendingReview);
      return adminJson(result);
    }
    const result = await overridePublishCurrent(db, spotify, notifyAlbumPendingReview);
    return adminJson(result, result.alreadyPublished ? 409 : 200);
  } catch (error) {
    if (isSpotifyError(error)) return adminJson({ error: error.message }, error.status);
    return adminJson({ error: "Could not apply playback override." }, 500);
  }
}
