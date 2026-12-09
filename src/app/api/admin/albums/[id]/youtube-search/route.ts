import { z } from "zod";

import { isRecordId } from "@/lib/admin-dashboard";
import { adminJson } from "@/lib/auth";
import { guardCms, invalidId, readCmsInput, type IdContext } from "@/lib/cms-api";
import { embedderUrl } from "@/lib/embedder";
import {
  isYouTubePlaylistId,
  isYouTubeVideoId,
  youtubePlaylistUrl,
  youtubeWatchUrl,
  type YouTubeSearchResult,
} from "@/lib/youtube";

const input = z.strictObject({
  query: z.string().trim().min(1).max(200).refine((value) => !value.includes("\0"), "Enter a search query."),
});

const itemSchema = z.object({
  kind: z.enum(["video", "playlist"]).optional().default("video"),
  videoId: z.string().nullable().optional().default(null),
  playlistId: z.string().nullable().optional().default(null),
  title: z.string(),
  channel: z.string().nullable(),
  durationSeconds: z.number().nonnegative().nullable().optional().default(null),
  trackCount: z.number().int().positive().nullable().optional().default(null),
  thumbnailUrl: z.string().nullable().optional().default(null),
}).refine((item) => (
  item.kind === "playlist"
    ? typeof item.playlistId === "string" && isYouTubePlaylistId(item.playlistId)
    : typeof item.videoId === "string" && isYouTubeVideoId(item.videoId)
));

const output = z.object({
  results: z.array(itemSchema).max(8),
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

  const signal = AbortSignal.timeout(30_000);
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
    const results: YouTubeSearchResult[] = result.data.results.map((item) => {
      if (item.kind === "playlist" && item.playlistId) {
        return {
          kind: "playlist",
          videoId: null,
          playlistId: item.playlistId,
          title: item.title,
          channel: item.channel,
          durationSeconds: null,
          trackCount: item.trackCount,
          url: youtubePlaylistUrl(item.playlistId),
          thumbnailUrl: item.thumbnailUrl && item.thumbnailUrl.startsWith("https://") ? item.thumbnailUrl : null,
        };
      }
      const videoId = item.videoId!;
      return {
        kind: "video",
        videoId,
        playlistId: null,
        title: item.title,
        channel: item.channel,
        durationSeconds: item.durationSeconds,
        trackCount: null,
        url: youtubeWatchUrl(videoId),
        thumbnailUrl: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
      };
    });
    return adminJson({ results });
  } catch {
    return signal.aborted ? timedOut() : failed();
  }
}
