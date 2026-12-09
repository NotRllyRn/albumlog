import type { ReactNode } from "react";

import { artistLine } from "@/components/public/cover-art";
import type { RecapData } from "@/components/public/types";

/** Fired by the "Replay recap" button on /stats. */
export const replayRecapEvent = "albumlog:replay-recap";
export const replayDays = 30;
export const crossfadeMs = 700;
export const recapBackdropMax = 48;
/** True 45 / 33⅓ RPM ratio (1.35×) shared by turntable physics and analog pitch-shift audio. */
export const rpm45Ratio = 45 / (100 / 3);

export const integer = new Intl.NumberFormat("en");
const hoursFormat = new Intl.NumberFormat("en", { maximumFractionDigits: 1 });
const recapDay = new Intl.DateTimeFormat("en", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });

export function durationInHours(value: number) {
  const display = hoursFormat.format(value);
  return `${display} ${display === "1" ? "hour" : "hours"}`;
}

/** Whole-hour rounding with <0.5h decimal guard so >0h never displays as "0 hours". */
export function wholeHours(value: number) {
  if (value > 0 && value < 0.5) return durationInHours(value);
  return plural(Math.round(value), "hour");
}

export function wholeHoursNumber(value: number) {
  if (value > 0 && value < 0.5) return hoursFormat.format(value);
  return integer.format(Math.round(value));
}

export function wholeHoursUnit(value: number) {
  if (value > 0 && value < 0.5) return hoursFormat.format(value) === "1" ? "hour" : "hours";
  return Math.round(value) === 1 ? "hour" : "hours";
}

export const plural = (count: number, word: string) => `${integer.format(count)} ${word}${count === 1 ? "" : "s"}`;

export function sinceText(days: number) {
  return days <= 0 ? "earlier today" : days === 1 ? "yesterday" : `${days} days ago`;
}

export function recapWindowLabel(data: RecapData, replay: boolean) {
  return replay || !data.since ? `Last ${replayDays} days` : `Since ${recapDay.format(new Date(data.since))}`;
}

export type RecapAlbum = RecapData["backdropCovers"][number];
export type Formation = "cloud" | "cascade" | "constellation" | "spotlight" | "rack";

export type BeatAudio = {
  url: string;
  trackTitle: string;
  artistName: string;
  albumSlug: string;
  candidates?: readonly { url: string; title: string }[];
};

export type ResumeSnapshot = {
  resumeIndex: number;
  paused: boolean;
  rpm: 33 | 45;
  tonearmCued: boolean;
  selectedCrateIndex: number | null;
  audition: BeatAudio | null;
  auditionAlbum: RecapAlbum | null;
  resolvedClip?: BeatAudio | null;
  failedUrls?: readonly string[];
  timedOutUrls?: readonly string[];
  clipTimeSec: number;
};

export type BeatRenderContext = {
  paused: boolean;
  reduced: boolean;
  skipCountUp: boolean;
  activeAudioSlug: string | null;
  isPlaying: boolean;
  auditionAlbum: (album: RecapAlbum) => void;
  openInCrate: (album: RecapAlbum) => void;
  close: () => void;
  tappedSlug: string | null;
  onSleeveTap: (album: RecapAlbum) => void;
  onInteractChange: (interacting: boolean) => void;
  onPlatterHoldChange: (held: boolean) => void;
  selectedCrateIndex: number | null;
  onSelectCrateIndex: (index: number) => void;
  tonearmCued: boolean;
  onTonearmToggle: () => void;
  rpm: 33 | 45;
  onRpmToggle: () => void;
};

export type Beat = {
  key: string;
  label: string;
  formation: Formation;
  durationMs: number;
  interactive?: boolean;
  heroAlbum: RecapAlbum | null;
  initialCrateIndex?: number;
  foregroundIds?: string[];
  focusIds?: string[];
  audio: BeatAudio | null;
  rackAudio?: BeatAudio[];
  render: (ctx: BeatRenderContext) => ReactNode;
};

export function albumAudio(album: RecapAlbum | null | undefined): BeatAudio | null {
  if (!album?.previewUrl) return null;
  const candidates = album.previewCandidates?.length
    ? album.previewCandidates
    : [{ url: album.previewUrl, title: album.previewTrackTitle || album.title }];
  return {
    url: album.previewUrl,
    trackTitle: album.previewTrackTitle || album.title,
    artistName: artistLine(album.artists),
    albumSlug: album.slug,
    candidates,
  };
}

export function dedupeAlbums(lists: readonly (RecapAlbum | null | undefined)[][], max = recapBackdropMax): RecapAlbum[] {
  const seen = new Set<string>();
  const out: RecapAlbum[] = [];
  for (const list of lists) {
    for (const album of list) {
      if (!album || seen.has(album.id)) continue;
      seen.add(album.id);
      out.push(album);
      if (out.length >= max) return out;
    }
  }
  return out;
}

/**
 * Picks playable previews across chapters without repeating the same URL across beats
 * while unused playable records remain in the pool.
 */
export function createDistinctAudioPicker(pool: RecapAlbum[]) {
  const playablePool = pool.filter((album) => Boolean(album.previewUrl));
  const usedUrls = new Set<string>();

  return (preferred: (RecapAlbum | null | undefined)[], fallbackIndex: number): BeatAudio | null => {
    const unusedPreferred = preferred.find((album) => album?.previewUrl && !usedUrls.has(album.previewUrl));
    const unusedPool = unusedPreferred ?? playablePool.find((album) => album.previewUrl && !usedUrls.has(album.previewUrl));
    const fallback = unusedPool
      ?? preferred.find((album) => Boolean(album?.previewUrl))
      ?? (playablePool.length > 0 ? playablePool[fallbackIndex % playablePool.length] : null);
    const clip = albumAudio(fallback);
    if (clip) usedUrls.add(clip.url);
    return clip;
  };
}

/**
 * Mid-recap album inspection suspends at the exact beat index and resumes on modal close.
 * Opening an album from the Finale (last beat) exits permanently to the main dashboard.
 */
export function nextResumeIndex(beatIndex: number, totalBeats: number, isInteractive = false): number | null {
  if (totalBeats <= 0) return null;
  const lastIndex = totalBeats - 1;
  if (isInteractive || beatIndex >= lastIndex) return null;
  return Math.max(0, Math.min(beatIndex, lastIndex - 1));
}
