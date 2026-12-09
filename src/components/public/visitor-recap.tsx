"use client";

import { Disc3, X } from "lucide-react";
import { usePathname, useRouter } from "next/navigation";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";

import { albumModalClosedEvent, openAlbumEvent } from "@/components/public/catalog";
import { useSiteAudio, useSiteAudioSnapshot } from "@/components/public/site-audio";
import type { RecapData } from "@/components/public/types";
import { buildIntroBeats, buildRecapBeats } from "./recap-beats";
import { RecapGate } from "./recap-gate";
import {
  crossfadeMs,
  dedupeAlbums,
  recapBackdropMax,
  recapWindowLabel,
  replayDays,
  replayRecapEvent,
  type BeatAudio,
  type RecapAlbum,
  type ResumeSnapshot,
} from "./recap-model";
import { ListeningRoom } from "./recap-stage";

const lastVisitedKey = "albumlog_last_visited_at";
const introSeenKey = "albumlog_intro_seen";

function read(storage: () => Storage, key: string) {
  try { return storage().getItem(key); } catch { return null; }
}
function write(storage: () => Storage, key: string, value: string) {
  try { storage().setItem(key, value); } catch { /* storage blocked: recaps just won't persist */ }
}
const local = () => window.localStorage;

function markVisited(cutoff?: string | null, options?: { rebaseIfMatches?: string | null }) {
  if (!cutoff) return;
  const parsed = Date.parse(cutoff);
  if (!Number.isFinite(parsed)) return;
  const existing = read(local, lastVisitedKey);
  const existingMs = existing ? Date.parse(existing) : NaN;
  const shouldRebase = Boolean(options?.rebaseIfMatches && existing === options.rebaseIfMatches && existingMs > parsed);
  if (!Number.isFinite(existingMs) || parsed > existingMs || shouldRebase) {
    write(local, lastVisitedKey, cutoff);
  }
  write(local, introSeenKey, "1");
}

function dedupePlaylist(tracks: readonly BeatAudio[] | undefined, fallback: BeatAudio) {
  if (!tracks?.length) return [{ id: fallback.url, url: fallback.url }];
  const seen = new Set<string>();
  const unique: { id: string; url: string }[] = [];
  for (const track of tracks) {
    if (seen.has(track.url)) continue;
    seen.add(track.url);
    unique.push({ id: track.url, url: track.url });
  }
  return unique.length ? unique : [{ id: fallback.url, url: fallback.url }];
}

function hasOpenDialog(ignoreRoom = false) {
  if (typeof document === "undefined") return false;
  return Boolean(document.querySelector(ignoreRoom ? "dialog[open]:not(.rc-room)" : "dialog[open]"));
}

async function fetchRecap(signal: AbortSignal, since?: string) {
  const response = await fetch(since ? `/api/recap?since=${encodeURIComponent(since)}` : "/api/recap", { cache: "no-store", signal });
  if (!response.ok) throw new Error(`Recap failed: ${response.status}`);
  return (await response.json()) as RecapData;
}

type Mode = ({ kind: "intro"; data: RecapData | null } | { kind: "recap"; data: RecapData }) & {
  replay: boolean;
  needsGate?: boolean;
  launcher?: HTMLElement | null;
  startIndex?: number;
  resume?: ResumeSnapshot | null;
  openNonce?: number;
};

type SuspendedStory = {
  story: Mode;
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

/**
 * Site-wide Listening Room experience.
 * - First visits on `/`: automatically opens the Archive Tour as soon as `/api/recap` resolves.
 * - Returning visits on `/`: automatically opens the Recap when `hasNewActivity` is true.
 * - Clicking an album mid-recap suspends at the exact chapter + state and resumes there when the modal closes
 *   (or via Browser Back); clicking an album on the Finale exits permanently to the main dashboard.
 * - Manual replay from `/stats` or the compact corner pill opens straight into the room.
 */
export function VisitorRecap() {
  const [story, setStory] = useState<Mode | null>(null);
  const [suspended, setSuspended] = useState<SuspendedStory | null>(null);
  const [replayMode, setReplayMode] = useState<Mode | null>(null);
  const [pillDismissed, setPillDismissed] = useState(false);

  const autoCheckedRef = useRef(false);
  const pendingAutoModeRef = useRef<Mode | null>(null);
  const pillBtnRef = useRef<HTMLButtonElement>(null);
  const focusPillOnCloseRef = useRef(false);
  const openNonceRef = useRef(0);
  const storyOwner = useId();
  const controller = useSiteAudio();
  const audio = useSiteAudioSnapshot();
  const pathname = usePathname();
  const router = useRouter();
  const prevPathRef = useRef(pathname);

  // Auto-launch on `/` for first-time visitors and returning visitors with new activity.
  useEffect(() => {
    if (pathname !== "/" || autoCheckedRef.current) return;

    autoCheckedRef.current = true;
    let settled = false;
    const abort = new AbortController();
    const { signal } = abort;
    const last = read(local, lastVisitedKey);
    const valid = last && Number.isFinite(Date.parse(last)) ? last : null;

    if (valid) {
      fetchRecap(signal, valid).then((data) => {
        if (signal.aborted) return;
        settled = true;
        if (data.hasNewActivity) {
          const mode: Mode = { kind: "recap", data, replay: false, needsGate: true, startIndex: 0, resume: null, openNonce: ++openNonceRef.current };
          setReplayMode(mode);
          if (hasOpenDialog()) pendingAutoModeRef.current = mode;
          else setStory(mode);
        } else {
          markVisited(data.asOf, { rebaseIfMatches: valid });
        }
      }, () => {
        /* Allow retry on next visit if fetch failed. */
        if (!signal.aborted) autoCheckedRef.current = false;
      });
    } else if (!read(local, introSeenKey)) {
      const openIntro = (data: RecapData | null) => {
        if (signal.aborted) return;
        settled = true;
        const mode: Mode = { kind: "intro", data, replay: false, needsGate: true, startIndex: 0, resume: null, openNonce: ++openNonceRef.current };
        setReplayMode(mode);
        if (hasOpenDialog()) pendingAutoModeRef.current = mode;
        else setStory(mode);
      };
      fetchRecap(signal).then(openIntro, () => openIntro(null));
    } else {
      // Repair missing/invalid lastVisitedAt when introSeen is already set by fetching server asOf.
      fetchRecap(signal).then((data) => {
        if (signal.aborted) return;
        settled = true;
        markVisited(data.asOf);
      }, () => {
        if (!signal.aborted) autoCheckedRef.current = false;
      });
    }

    return () => {
      abort.abort();
      if (!settled) autoCheckedRef.current = false;
    };
  }, [pathname]);

  // Clear automatic gate/story and suspended mid-recap session when leaving `/`.
  useEffect(() => {
    const prev = prevPathRef.current;
    prevPathRef.current = pathname;
    if (pathname !== "/") {
      pendingAutoModeRef.current = null;
      autoCheckedRef.current = false;
    }
    if (prev === "/" && pathname !== "/") {
      if (story && !story.replay) {
        if (!story.needsGate) markVisited(story.data?.asOf);
        controller.release(storyOwner);
        queueMicrotask(() => setStory(null));
      }
      if (suspended) {
        if (!suspended.story.replay) markVisited(suspended.story.data?.asOf);
        queueMicrotask(() => setSuspended(null));
      }
    }
  }, [pathname, story, suspended, controller, storyOwner]);

  // Manual replay event fired from /stats "Replay recap".
  useEffect(() => {
    let replayAbort: AbortController | undefined;
    const onReplay = (event: Event) => {
      const launcher = event.target instanceof HTMLElement ? event.target : document.activeElement instanceof HTMLElement ? document.activeElement : null;
      replayAbort?.abort();
      replayAbort = new AbortController();
      const { signal } = replayAbort;
      // Synchronously unlock both audio decks inside the click gesture.
      controller.unlockDecks(storyOwner);
      const since = new Date(Date.now() - replayDays * 86_400_000).toISOString();
      fetchRecap(signal, since).then(
        (data) => {
          if (!signal.aborted) {
            const mode: Mode = { kind: "recap", data, replay: true, launcher, startIndex: 0, resume: null, openNonce: ++openNonceRef.current };
            setSuspended(null);
            setReplayMode(mode);
            setStory(mode);
          }
        },
        () => {
          if (!signal.aborted) {
            const mode: Mode = { kind: "intro", data: null, replay: true, launcher, startIndex: 0, resume: null, openNonce: ++openNonceRef.current };
            setSuspended(null);
            setReplayMode(mode);
            setStory(mode);
          }
        },
      );
    };
    window.addEventListener(replayRecapEvent, onReplay);
    return () => {
      window.removeEventListener(replayRecapEvent, onReplay);
      replayAbort?.abort();
      controller.release(storyOwner);
    };
  }, [controller, storyOwner]);

  // Single modal-close handler: suspended replay takes priority over any deferred auto-gate.
  useEffect(() => {
    const onAlbumClosed = (event: Event) => {
      const detail = (event as CustomEvent<{ navigated?: boolean }>).detail;
      if (suspended) {
        pendingAutoModeRef.current = null;
        if (detail?.navigated) {
          if (!suspended.story.replay) markVisited(suspended.story.data?.asOf);
          setSuspended(null);
          return;
        }
        // Cue the saved preview directly inside the close gesture so iOS & Safari resume without another tap.
        const beats = suspended.story.kind === "intro"
          ? buildIntroBeats(suspended.story.data)
          : buildRecapBeats(suspended.story.data, suspended.story.replay);
        const targetBeat = beats[suspended.resumeIndex] ?? beats[0];
        const excludedSet = new Set([...(suspended.failedUrls ?? []), ...(suspended.timedOutUrls ?? [])]);
        const pickPlayable = (clip: BeatAudio | null | undefined): BeatAudio | null => {
          if (!clip) return null;
          if (!excludedSet.has(clip.url)) return clip;
          const cands = clip.candidates?.length ? clip.candidates : [{ url: clip.url, title: clip.trackTitle }];
          const match = cands.find((c) => !excludedSet.has(c.url));
          return match ? { ...clip, url: match.url, trackTitle: match.title || clip.trackTitle } : null;
        };
        const resumeClip = pickPlayable(suspended.resolvedClip) ?? pickPlayable(suspended.audition) ?? pickPlayable(targetBeat?.audio);
        const shouldPlay = !suspended.paused && suspended.tonearmCued && Boolean(resumeClip);
        const matchesSavedOffset = Boolean(
          resumeClip && suspended.resolvedClip && resumeClip.url === suspended.resolvedClip.url && suspended.clipTimeSec > 0,
        );
        if (shouldPlay && resumeClip) {
          const playlist = dedupePlaylist(targetBeat?.rackAudio, resumeClip);
          controller.crossfade(storyOwner, { id: resumeClip.url, url: resumeClip.url }, {
            durationMs: targetBeat?.interactive ? 520 : crossfadeMs,
            playlist,
            preloadUrl: beats[suspended.resumeIndex + 1]?.audio?.url,
            startTimeSec: matchesSavedOffset ? suspended.clipTimeSec : undefined,
            unlockStandby: true,
            immediate: true,
          });
        }
        const resume: ResumeSnapshot = {
          resumeIndex: suspended.resumeIndex,
          paused: suspended.paused,
          rpm: suspended.rpm,
          tonearmCued: suspended.tonearmCued,
          selectedCrateIndex: suspended.selectedCrateIndex,
          audition: suspended.audition,
          auditionAlbum: suspended.auditionAlbum,
          resolvedClip: suspended.resolvedClip ?? null,
          failedUrls: suspended.failedUrls,
          timedOutUrls: suspended.timedOutUrls,
          clipTimeSec: suspended.clipTimeSec,
        };
        setStory({
          ...suspended.story,
          needsGate: false,
          startIndex: suspended.resumeIndex,
          resume,
          openNonce: ++openNonceRef.current,
        });
        setSuspended(null);
        return;
      }

      const pending = pendingAutoModeRef.current;
      if (!pending || pathname !== "/") return;
      pendingAutoModeRef.current = null;
      if (detail?.navigated) {
        autoCheckedRef.current = false;
        return;
      }
      setStory(pending);
    };
    window.addEventListener(albumModalClosedEvent, onAlbumClosed);
    return () => window.removeEventListener(albumModalClosedEvent, onAlbumClosed);
  }, [suspended, pathname, controller, storyOwner]);

  const closeStory = useCallback(() => {
    if (story && !story.replay) markVisited(story.data?.asOf);
    controller.setPlaybackRate(storyOwner, 1);
    controller.release(storyOwner);
    setSuspended(null);
    const pending = pendingAutoModeRef.current;
    if (story?.replay && pending && pathname === "/" && !hasOpenDialog(true)) {
      pendingAutoModeRef.current = null;
      setStory(pending);
      return;
    }
    setStory(null);
  }, [story, pathname, controller, storyOwner]);

  const handleOpenAlbum = useCallback((album: RecapAlbum, resume: ResumeSnapshot | null) => {
    const isMidRecap = Boolean(story && resume !== null);
    if (story && resume !== null) {
      setSuspended({
        story,
        resumeIndex: resume.resumeIndex,
        paused: resume.paused,
        rpm: resume.rpm,
        tonearmCued: resume.tonearmCued,
        selectedCrateIndex: resume.selectedCrateIndex,
        audition: resume.audition,
        auditionAlbum: resume.auditionAlbum,
        resolvedClip: resume.resolvedClip ?? null,
        failedUrls: resume.failedUrls,
        timedOutUrls: resume.timedOutUrls,
        clipTimeSec: resume.clipTimeSec,
      });
      setStory(null);
    } else {
      if (story && !story.replay) markVisited(story.data?.asOf);
      setSuspended(null);
      setStory(null);
    }

    if (pathname === "/") {
      window.dispatchEvent(new CustomEvent(openAlbumEvent, { detail: { slug: album.slug, album, fromRecap: isMidRecap } }));
    } else {
      router.push(`/?album=${encodeURIComponent(album.slug)}`);
    }
  }, [story, pathname, router]);

  const primeStoryAudio = useCallback((mode: Mode, beats: ReturnType<typeof buildIntroBeats>) => {
    const first = beats[0];
    if (first?.audio) {
      controller.crossfade(storyOwner, { id: first.audio.url, url: first.audio.url }, {
        durationMs: first.interactive ? 520 : crossfadeMs,
        playlist: dedupePlaylist(first.rackAudio, first.audio),
        preloadUrl: beats[1]?.audio?.url,
        unlockStandby: true,
        immediate: true,
      });
    } else {
      controller.unlockDecks(storyOwner);
    }
    void mode;
  }, [controller, storyOwner]);

  const relaunchFromPill = (mode: Mode, launcher: HTMLButtonElement) => {
    focusPillOnCloseRef.current = true;
    if (mode.data) {
      const beats = mode.kind === "intro" ? buildIntroBeats(mode.data) : buildRecapBeats(mode.data, mode.replay);
      primeStoryAudio(mode, beats);
    } else {
      controller.unlockDecks(storyOwner);
    }
    setSuspended(null);
    setStory({ ...mode, needsGate: false, launcher, startIndex: 0, resume: null, openNonce: ++openNonceRef.current });
  };

  const enterFromGate = useCallback(() => {
    setStory((current) => (current ? { ...current, needsGate: false } : null));
  }, []);

  const dismissGateToDashboard = useCallback(() => {
    if (story && !story.replay) markVisited(story.data?.asOf);
    setSuspended(null);
    setStory(null);
  }, [story]);

  const activeStage = useMemo(() => {
    if (!story) return null;
    const beats = story.kind === "intro" ? buildIntroBeats(story.data) : buildRecapBeats(story.data, story.replay);
    const stageAlbums = story.data
      ? dedupeAlbums([
          story.data.backdropCovers,
          story.data.newAlbums,
          story.data.mostSpunAlbum ? [story.data.mostSpunAlbum] : [],
          story.data.archiveSummary.favoriteAlbums,
        ], recapBackdropMax)
      : [];
    const contextLabel = story.kind === "intro"
      ? "Archive tour"
      : recapWindowLabel(story.data, story.replay);
    const label = story.kind === "intro" ? "Archive listening room tour" : "Listening room recap";
    return { beats, stageAlbums, contextLabel, label };
  }, [story]);

  const showReplayPill = !story && !suspended && !pillDismissed && replayMode !== null && pathname === "/";

  useEffect(() => {
    if (showReplayPill && focusPillOnCloseRef.current) {
      focusPillOnCloseRef.current = false;
      pillBtnRef.current?.focus({ preventScroll: true });
    }
  }, [showReplayPill]);

  return (
    <>
      {showReplayPill && replayMode && (
        <aside className="rc-replay-pill" role="region" aria-label="Replay listening room">
          <button
            ref={pillBtnRef}
            type="button"
            className="rc-replay-pill-btn"
            onClick={(event) => relaunchFromPill(replayMode, event.currentTarget)}
          >
            <Disc3 size={14} aria-hidden="true" />
            <span>Replay listening room</span>
          </button>
          <button
            type="button"
            className="rc-replay-pill-close"
            aria-label="Hide replay listening room button"
            onClick={() => setPillDismissed(true)}
          >
            <X size={13} aria-hidden="true" />
          </button>
        </aside>
      )}

      {story && activeStage && story.needsGate && (
        <RecapGate
          key={`gate-${story.kind}-${story.openNonce ?? 0}`}
          albums={activeStage.stageAlbums}
          contextLabel={activeStage.contextLabel}
          headline={story.kind === "intro" ? "Step into the listening room." : "New spins since last time."}
          newCount={story.data?.newAlbums.length ?? 0}
          isIntro={story.kind === "intro"}
          hasAudio={activeStage.beats.some((beat) => Boolean(beat.audio))}
          muted={audio.muted}
          onPrimeAudio={() => primeStoryAudio(story, activeStage.beats)}
          onEnterComplete={enterFromGate}
          onGoToDashboard={dismissGateToDashboard}
        />
      )}

      {story && activeStage && !story.needsGate && (
        <ListeningRoom
          key={`${story.kind}-${story.replay}-${story.openNonce ?? 0}`}
          beats={activeStage.beats}
          stageAlbums={activeStage.stageAlbums}
          label={activeStage.label}
          contextLabel={activeStage.contextLabel}
          owner={storyOwner}
          launcher={story.launcher ?? null}
          initialIndex={story.startIndex ?? 0}
          initialResume={story.resume ?? null}
          onClose={closeStory}
          onOpenAlbum={handleOpenAlbum}
        />
      )}
    </>
  );
}
