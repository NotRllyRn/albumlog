import { z } from "zod";

import { isRecordId } from "@/lib/admin-dashboard";
import { adminJson } from "@/lib/auth";
import { guardCms, invalidId, readCmsInput, type IdContext } from "@/lib/cms-api";
import { embedderUrl } from "@/lib/embedder";
import {
  isYouTubePlaylistId,
  isYouTubeVideoId,
  normalizeYouTubeUrl,
  youtubePlaylistUrl,
  youtubeWatchUrl,
  type YouTubeInspectResult,
} from "@/lib/youtube";

const input = z.strictObject({
  url: z.string().trim().min(1).max(2_048),
});

const videoOutput = z.object({
  kind: z.literal("video"),
  videoId: z.string().refine(isYouTubeVideoId),
  title: z.string(),
  channel: z.string().nullable(),
  durationSeconds: z.number().nonnegative().nullable(),
  chapters: z.array(z.object({
    title: z.string(),
    startSeconds: z.number().nonnegative(),
    endSeconds: z.number().nonnegative(),
  })).max(80),
});

const playlistOutput = z.object({
  kind: z.literal("playlist"),
  playlistId: z.string().refine(isYouTubePlaylistId),
  title: z.string(),
  channel: z.string().nullable(),
  items: z.array(z.object({
    videoId: z.string().refine(isYouTubeVideoId),
    title: z.string(),
    durationSeconds: z.number().nonnegative().nullable(),
  })).max(60),
});

const output = z.discriminatedUnion("kind", [videoOutput, playlistOutput]);

export async function POST(request: Request, { params }: IdContext) {
  const blocked = await guardCms(request, "json");
  if (blocked) return blocked;

  const { id } = await params;
  if (!isRecordId(id)) return invalidId("album");

  const parsed = await readCmsInput(request, input);
  if (!parsed.ok) return parsed.response;
  const normalized = normalizeYouTubeUrl(parsed.data.url);
  if (!normalized) return adminJson({ error: "Enter a YouTube video or playlist URL." }, 400);

  const offline = () => adminJson({ error: "Audio embedder is offline. Start it to inspect YouTube." }, 503);
  const timedOut = () => adminJson({ error: "YouTube inspect timed out. Try again." }, 504);
  const failed = () => adminJson({ error: "Could not inspect YouTube URL." }, 502);
  const baseUrl = embedderUrl();
  if (!baseUrl) return offline();

  const signal = AbortSignal.timeout(25_000);
  let response: Response;
  try {
    response = await fetch(`${baseUrl}/inspect-youtube`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: normalized }),
      cache: "no-store",
      redirect: "error",
      signal,
    });
  } catch {
    return signal.aborted ? timedOut() : offline();
  }
  if (response.status === 503) return adminJson({ error: "YouTube inspect is busy. Try again." }, 503);
  if (response.status === 504) return timedOut();
  if (!response.ok) return failed();

  try {
    const parsedOut = output.safeParse(await response.json());
    if (!parsedOut.success) return failed();
    const data = parsedOut.data;
    const inspect: YouTubeInspectResult = data.kind === "playlist"
      ? {
          kind: "playlist",
          playlistId: data.playlistId,
          title: data.title,
          channel: data.channel,
          url: youtubePlaylistUrl(data.playlistId),
          items: data.items.map((item) => ({
            ...item,
            url: youtubeWatchUrl(item.videoId),
          })),
        }
      : {
          kind: "video",
          videoId: data.videoId,
          title: data.title,
          channel: data.channel,
          durationSeconds: data.durationSeconds,
          url: youtubeWatchUrl(data.videoId),
          chapters: data.chapters,
        };
    return adminJson({ inspect });
  } catch {
    return signal.aborted ? timedOut() : failed();
  }
}
