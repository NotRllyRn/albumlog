import { z } from "zod";

import { isRecordId } from "@/lib/admin-dashboard";
import { adminJson } from "@/lib/auth";
import { guardCms, invalidId, readCmsInput, type IdContext } from "@/lib/cms-api";
import { embedderUrl } from "@/lib/embedder";
import { isYouTubeVideoId, youtubeWatchUrl, type YouTubeSearchResult } from "@/lib/youtube";

const input = z.strictObject({
  query: z.string().trim().min(1).max(200).refine((value) => !value.includes("\0"), "Enter a search query."),
});

const output = z.object({
  results: z.array(z.object({
    videoId: z.string().refine(isYouTubeVideoId),
    title: z.string(),
    channel: z.string().nullable(),
    durationSeconds: z.number().nonnegative().nullable(),
  })).max(8),
});

export async function POST(request: Request, { params }: IdContext) {
  const blocked = await guardCms(request, "json");
  if (blocked) return blocked;

  const { id } = await params;
  if (!isRecordId(id)) return invalidId("album");

  const parsed = await readCmsInput(request, input);
  if (!parsed.ok) return parsed.response;
  const offline = () => adminJson({ error: "Audio embedder is offline. Start it to search YouTube." }, 503);
  const timedOut = () => adminJson({ error: "YouTube search timed out. Try again." }, 504);
  const failed = () => adminJson({ error: "YouTube search failed. Try again." }, 502);
  const baseUrl = embedderUrl();
  if (!baseUrl) return offline();

  const signal = AbortSignal.timeout(25_000);
  let response: Response;
  try {
    response = await fetch(`${baseUrl}/search-youtube`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(parsed.data),
      cache: "no-store",
      redirect: "error",
      signal,
    });
  } catch {
    return signal.aborted ? timedOut() : offline();
  }
  if (response.status === 503) return adminJson({ error: "YouTube search is busy. Try again." }, 503);
  if (response.status === 504) return timedOut();
  if (!response.ok) return failed();

  try {
    const result = output.safeParse(await response.json());
    if (!result.success) return failed();
    const results: YouTubeSearchResult[] = result.data.results.map((video) => ({
      ...video,
      url: youtubeWatchUrl(video.videoId),
      thumbnailUrl: `https://i.ytimg.com/vi/${video.videoId}/hqdefault.jpg`,
    }));
    return adminJson({ results });
  } catch {
    return signal.aborted ? timedOut() : failed();
  }
}
