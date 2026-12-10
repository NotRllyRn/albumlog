import { z } from "zod";

import { saveAlbumAudioSource, type AudioSourceTrackMap } from "@/lib/admin-cms";
import { isRecordId } from "@/lib/admin-dashboard";
import { adminJson } from "@/lib/auth";
import { cmsResponse, guardCms, invalidId, readCmsInput, type IdContext } from "@/lib/cms-api";
import { wakeEmbedder } from "@/lib/embedder";
import { isYouTubeVideoId, normalizeYouTubeUrl } from "@/lib/youtube";

const trackAssignment = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("video"),
    videoId: z.string().refine(isYouTubeVideoId, "Invalid YouTube video ID."),
  }),
  z.strictObject({
    kind: z.literal("chapter"),
    startSeconds: z.number().nonnegative().max(43_200),
    endSeconds: z.number().positive().max(43_200),
  }).refine((c) => c.endSeconds > c.startSeconds, "Chapter end must be after start."),
]);

const input = z.strictObject({
  url: z.string().trim().max(2_048).nullable(),
  reembed: z.boolean().optional(),
  importTracks: z.array(z.strictObject({
    title: z.string().trim().min(1).max(300),
    durationMs: z.number().int().positive().max(10_800_000).nullable(),
  })).max(60).optional(),
  trackMap: z.record(z.guid(), trackAssignment).refine((m) => Object.keys(m).length <= 80, "Too many track assignments.").optional(),
});

export async function POST(request: Request, { params }: IdContext) {
  const blocked = await guardCms(request, "json");
  if (blocked) return blocked;

  const { id } = await params;
  if (!isRecordId(id)) return invalidId("album");

  const parsed = await readCmsInput(request, input);
  if (!parsed.ok) return parsed.response;
  const { url, reembed, importTracks, trackMap } = parsed.data;
  const normalized = url ? normalizeYouTubeUrl(url) : null;
  if (url && !normalized) return adminJson({ error: "Enter a YouTube video or playlist URL." }, 400);

  return cmsResponse(async () => {
    const result = await saveAlbumAudioSource(
      id,
      normalized,
      reembed !== false,
      importTracks,
      trackMap as AudioSourceTrackMap | undefined,
    );
    if (result.queued) wakeEmbedder();
    return result;
  });
}
