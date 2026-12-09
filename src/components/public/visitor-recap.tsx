"use client";

import { Disc3, X } from "lucide-react";
import { usePathname, useRouter } from "next/navigation";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";

import { albumModalClosedEvent, openAlbumEvent } from "@/components/public/catalog";
import { useSiteAudio } from "@/components/public/site-audio";
import type { RecapData } from "@/components/public/types";
import { buildIntroBeats, buildRecapBeats } from "./recap-beats";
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

function markVisited() {
  write(local, lastVisitedKey, new Date().toISOString());
  write(local, introSeenKey, "1");
}

async function fetchRecap(signal: AbortSignal, since?: string) {
  const response = await fetch(since ? `/api/recap?since=${encodeURIComponent(since)}` : "/api/recap", { cache: "no-store", signal });
  if (!response.ok) throw new Error(`Recap failed: ${response.status}`);
  return (await response.json()) as RecapData;
}

type Mode = ({ kind: "intro"; data: RecapData | null } | { kind: "recap"; data: RecapData }) & {
  replay: boolean;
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
  const openNonceRef = useRef(0);
  const storyOwner = useId();
  const controller = useSiteAudio();
  const pathname = usePathname();
  const router = useRouter();
  const prevPathRef = useRef(pathname);

  // Auto-launch on `/` for first-time visitors and returning visitors with new activity.
  useEffect(() => {
    if (pathname !== "/" || autoCheckedRef.current) return;
    if (typeof window !== "undefined" && new URLSearchParams(window.location.search).has("album")) {
      return;
    }

    autoCheckedRef.current = true;
    let settled = false;
    const abort = new AbortController();
    const { signal } = abort;
    const last = read(local, lastVisitedKey);
    const valid = last && Date.parse(last) <= Date.now() ? last : null;

    if (valid) {
      fetchRecap(signal, valid).then((data) => {
        if (signal.aborted) return;
        settled = true;
        if (data.hasNewActivity) {
          const mode: Mode = { kind: "recap", data, replay: false, startIndex: 0, resume: null, openNonce: ++openNonceRef.current };
          setReplayMode(mode);
          setStory(mode);
        } else {
          markVisited();
        }
      }, () => {
        /* Allow retry on next visit if fetch failed. */
        if (!signal.aborted) autoCheckedRef.current = false;
      });
    } else if (!read(local, introSeenKey)) {
      const openIntro = (data: RecapData | null) => {
        if (signal.aborted) return;
        settled = true;
        const mode: Mode = { kind: "intro", data, replay: false, startIndex: 0, resume: null, openNonce: ++openNonceRef.current };
        setReplayMode(mode);
        setStory(mode);
      };
      fetchRecap(signal).then(openIntro, () => openIntro(null));
    } else {
      settled = true;
      markVisited();
    }

    return () => {
      abort.abort();
      if (!settled) autoCheckedRef.current = false;
    };
  }, [pathname]);

  // Clear suspended mid-recap session if user navigates away from `/` without closing the modal.
  useEffect(() => {
    const prev = prevPathRef.current;
    prevPathRef.current = pathname;
    if (prev === "/" && pathname !== "/" && suspended) {
      if (!suspended.story.replay) markVisited();
      setSuspended(null);
    }
  }, [pathname, suspended]);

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

  // Resume suspended mid-recap session when the album notes modal closes or Browser Back pops it.
  useEffect(() => {
    if (!suspended) return;
    const onAlbumClosed = (event: Event) => {
      const detail = (event as CustomEvent<{ navigated?: boolean }>).detail;
      if (detail?.navigated) {
        if (!suspended.story.replay) markVisited();
        setSuspended(null);
        return;
      }
      // Prime decks inside the close click/Esc gesture so audio resumes smoothly on return.
      controller.unlockDecks(storyOwner);
      const resume: ResumeSnapshot = {
        resumeIndex: suspended.resumeIndex,
        paused: suspended.paused,
        rpm: suspended.rpm,
        tonearmCued: suspended.tonearmCued,
        selectedCrateIndex: suspended.selectedCrateIndex,
        audition: suspended.audition,
        auditionAlbum: suspended.auditionAlbum,
        clipTimeSec: suspended.clipTimeSec,
      };
      setStory({
        ...suspended.story,
        startIndex: suspended.resumeIndex,
        resume,
        openNonce: ++openNonceRef.current,
      });
      setSuspended(null);
    };
    window.addEventListener(albumModalClosedEvent, onAlbumClosed);
    return () => window.removeEventListener(albumModalClosedEvent, onAlbumClosed);
  }, [suspended, controller, storyOwner]);

  const closeStory = useCallback(() => {
    if (story && !story.replay) markVisited();
    setSuspended(null);
    setStory(null);
  }, [story]);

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
        clipTimeSec: resume.clipTimeSec,
      });
      setStory(null);
    } else {
      if (story && !story.replay) markVisited();
      setSuspended(null);
      setStory(null);
    }

    if (pathname === "/") {
      window.dispatchEvent(new CustomEvent(openAlbumEvent, { detail: { slug: album.slug, album, fromRecap: isMidRecap } }));
    } else {
      router.push(`/?album=${encodeURIComponent(album.slug)}`);
    }
  }, [story, pathname, router]);

  const relaunchFromPill = (mode: Mode, launcher: HTMLButtonElement) => {
    controller.unlockDecks(storyOwner);
    if (mode.data) {
      const beats = mode.kind === "intro" ? buildIntroBeats(mode.data) : buildRecapBeats(mode.data, mode.replay);
      const first = beats[0];
      if (first?.audio) {
        controller.crossfade(storyOwner, { id: first.audio.url, url: first.audio.url }, {
          durationMs: first.interactive ? 520 : crossfadeMs,
          playlist: first.rackAudio?.length
            ? first.rackAudio.map((track) => ({ id: track.url, url: track.url }))
            : [{ id: first.audio.url, url: first.audio.url }],
          preloadUrl: beats[1]?.audio?.url,
        });
      }
    }
    setSuspended(null);
    setStory({ ...mode, launcher, startIndex: 0, resume: null, openNonce: ++openNonceRef.current });
  };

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

  return (
    <>
      {showReplayPill && replayMode && (
        <aside className="rc-replay-pill" role="region" aria-label="Replay listening room">
          <button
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

      {story && activeStage && (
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
