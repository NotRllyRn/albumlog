"use client";

import { useSyncExternalStore } from "react";

import type { NowPlayingData } from "@/components/public/types";

/**
 * One shared poller for GET /api/now-playing. The header pill and the /stats hero both subscribe,
 * so the site makes a single request every 15s, and none while the tab is hidden.
 */
const activePollMs = 10_000;
const pollMs = 15_000;
const playbackTtlMs = 90_000;

function nextPollDelay(data: NowPlayingData | null, receivedAt: number) {
  const track = data?.isPlaying ? data.track : null;
  if (!track) return pollMs;
  if (track.durationMs != null && track.positionMs != null) {
    const base = (data?.updatedAt ? Date.parse(data.updatedAt) : NaN) || receivedAt;
    const elapsed = Number.isFinite(base) ? Math.max(0, Date.now() - base) : 0;
    const remaining = Math.max(0, track.durationMs - (track.positionMs + elapsed));
    return Math.min(activePollMs, Math.max(3_000, remaining + 1_500));
  }
  return activePollMs;
}

export type NowPlayingState = { data: NowPlayingData | null; receivedAt: number; checked: boolean };

const serverState: NowPlayingState = { data: null, receivedAt: 0, checked: false };
let state = serverState;
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setTimeout> | undefined;
let inflight: AbortController | null = null;

function emit() {
  for (const listener of listeners) listener();
}

function schedule(delay = pollMs) {
  clearTimeout(timer);
  if (listeners.size && document.visibilityState === "visible") timer = setTimeout(poll, delay);
}

async function poll() {
  if (inflight || !listeners.size || document.visibilityState !== "visible") return;
  const controller = new AbortController();
  inflight = controller;
  try {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(pollMs)]);
    const response = await fetch("/api/now-playing", { cache: "no-store", signal });
    if (!response.ok) throw new Error(`Playback status failed: ${response.status}`);
    const data = (await response.json()) as NowPlayingData;
    if (inflight !== controller) return;
    state = { data, receivedAt: Date.now(), checked: true };
    emit();
  } catch {
    if (inflight === controller && (!state.checked || (state.data && Date.now() - state.receivedAt >= playbackTtlMs))) {
      state = { data: null, receivedAt: 0, checked: true };
      emit();
    }
  } finally {
    if (inflight === controller) {
      inflight = null;
      schedule(nextPollDelay(state.data, state.receivedAt));
    }
  }
}

function stopPolling() {
  clearTimeout(timer);
  inflight?.abort();
  inflight = null;
}

function onVisibility() {
  if (document.visibilityState !== "visible") {
    stopPolling();
    return;
  }
  schedule(Math.max(0, pollMs - (Date.now() - state.receivedAt)));
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (listeners.size === 1) {
    document.addEventListener("visibilitychange", onVisibility);
    onVisibility();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size) return;
    document.removeEventListener("visibilitychange", onVisibility);
    stopPolling();
    state = serverState;
  };
}

export function useNowPlaying() {
  return useSyncExternalStore(subscribe, () => state, () => serverState);
}

/* A shared one-second clock for progress bars and relative times. Server snapshot is 0 (render nothing time-based). */
let clockNow = 0;
const clockListeners = new Set<() => void>();
let clockTimer: ReturnType<typeof setInterval> | undefined;

function subscribeClock(listener: () => void) {
  clockListeners.add(listener);
  if (clockListeners.size === 1) {
    clockNow = Date.now();
    clockTimer = setInterval(() => {
      clockNow = Date.now();
      for (const fn of clockListeners) fn();
    }, 1000);
  }
  return () => {
    clockListeners.delete(listener);
    if (!clockListeners.size) clearInterval(clockTimer);
  };
}

export function useClock() {
  return useSyncExternalStore(subscribeClock, () => clockNow, () => 0);
}

const relative = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
const units: [Intl.RelativeTimeFormatUnit, number][] = [
  ["year", 31_536_000_000], ["month", 2_592_000_000], ["week", 604_800_000],
  ["day", 86_400_000], ["hour", 3_600_000], ["minute", 60_000],
];

export function timeAgo(iso: string, now: number) {
  const delta = Math.min(0, Date.parse(iso) - now);
  if (!Number.isFinite(delta)) return "";
  for (const [unit, ms] of units) {
    if (Math.abs(delta) >= ms) return relative.format(Math.ceil(delta / ms), unit);
  }
  return "just now";
}

export function clockTime(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** Accept HTTPS URLs and local album artwork. */
export function httpsUrl(url: string | null | undefined, host?: string) {
  if (!url) return null;
  try {
    if (!host && url.startsWith("/api/media/")) {
      const origin = "https://albumlog.invalid";
      const media = new URL(url, origin);
      return media.origin === origin && media.pathname.startsWith("/api/media/") ? media.pathname + media.search : null;
    }
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" || (host && parsed.host !== host)) return null;
    return parsed.href;
  } catch {
    return null;
  }
}
