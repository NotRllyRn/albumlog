import { z } from "zod";

import { saveAlbumAudioSource } from "@/lib/admin-cms";
import { isRecordId } from "@/lib/admin-dashboard";
import { adminJson } from "@/lib/auth";
import { cmsResponse, guardCms, invalidId, readCmsInput, type IdContext } from "@/lib/cms-api";
import { wakeEmbedder } from "@/lib/embedder";
import { normalizeYouTubeUrl } from "@/lib/youtube";

const input = z.strictObject({
  url: z.string().trim().max(2_048).nullable(),
  reembed: z.boolean().optional(),
  importTracks: z.array(z.strictObject({
    title: z.string().trim().min(1).max(300),
    durationMs: z.number().int().positive().max(10_800_000).nullable(),
  })).max(60).optional(),
});

export async function POST(request: Request, { params }: IdContext) {
  const blocked = await guardCms(request, "json");
  if (blocked) return blocked;

  const { id } = await params;
  if (!isRecordId(id)) return invalidId("album");

  const parsed = await readCmsInput(request, input);
  if (!parsed.ok) return parsed.response;
  const { url, reembed, importTracks } = parsed.data;
  const normalized = url ? normalizeYouTubeUrl(url) : null;
  if (url && !normalized) return adminJson({ error: "Enter a YouTube video or playlist URL." }, 400);

  return cmsResponse(async () => {
    const result = await saveAlbumAudioSource(id, normalized, reembed !== false, importTracks);
    if (result.queued) wakeEmbedder();
    return result;
  });
}
