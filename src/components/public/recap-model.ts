import type { ReactNode } from "react";

import { artistLine } from "@/components/public/cover-art";
import type { RecapData } from "@/components/public/types";

/** Fired by the "Replay recap" button on /stats. */
export const replayRecapEvent = "albumlog:replay-recap";
export const replayDays = 30;
export const crossfadeMs = 700;

export const integer = new Intl.NumberFormat("en");
const hoursFormat = new Intl.NumberFormat("en", { maximumFractionDigits: 1 });
const recapDay = new Intl.DateTimeFormat("en", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });

export function durationInHours(value: number) {
  const display = hoursFormat.format(value);
  return `${display} ${display === "1" ? "hour" : "hours"}`;
}

export function wholeHours(value: number) {
  if (value > 0 && value < 0.5) return durationInHours(value);
  return plural(Math.round(value), "hour");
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
};

export type Beat = {
  key: string;
  label: string;
  formation: Formation;
  durationMs: number;
  interactive?: boolean;
  heroAlbum: RecapAlbum | null;
  foregroundIds?: string[];
  focusIds?: string[];
  audio: BeatAudio | null;
  rackAudio?: BeatAudio[];
  render: (ctx: {
    paused: boolean;
    activeAudioSlug: string | null;
    isPlaying: boolean;
    auditionAlbum: (album: RecapAlbum) => void;
    openInCrate: (album: RecapAlbum) => void;
    close: () => void;
    tappedSlug: string | null;
    onSleeveTap: (album: RecapAlbum) => void;
    lightSleeve: (albumId: string | null) => void;
  }) => ReactNode;
};

export function albumAudio(album: RecapAlbum | null | undefined): BeatAudio | null {
  if (!album?.previewUrl) return null;
  return {
    url: album.previewUrl,
    trackTitle: album.previewTrackTitle || album.title,
    artistName: artistLine(album.artists),
    albumSlug: album.slug,
  };
}

export function dedupeAlbums(lists: readonly (RecapAlbum | null | undefined)[][], max = 16): RecapAlbum[] {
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
