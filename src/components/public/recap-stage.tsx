"use client";

import { ArrowLeft, ArrowRight, Pause, Play, RotateCw, Volume2, VolumeX, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent } from "react";

import { albumHue, coverSrc } from "@/components/public/cover-art";
import { useSiteAudio, useSiteAudioSnapshot } from "@/components/public/site-audio";
import { isTouchPrimary, useReducedMotion } from "@/components/public/theme";
import {
  albumAudio,
  crossfadeMs,
  nextResumeIndex,
  rpm45Ratio,
  type Beat,
  type BeatAudio,
  type RecapAlbum,
  type ResumeSnapshot,
} from "./recap-model";
import { RecapSleeves } from "./recap-sleeves";

function hasKeyboardFocus(target: EventTarget | null) {
  if (!(target instanceof HTMLElement)) return false;
  try { return target.matches(":focus-visible"); } catch { return true; }
}

/** Shift violet/lavender hues into warm studio tones so ambient light never turns purple. */
function warmHue(hue: number) {
  const h = ((hue % 360) + 360) % 360;
  if (h >= 245 && h <= 315) return (h + 95) % 360;
  return h;
}

function rgbToWarmHue(r: number, g: number, b: number) {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const delta = max - min;
  if (delta < 0.08) return 24;
  let hue = 0;
  if (max === rn) hue = ((gn - bn) / delta) % 6;
  else if (max === gn) hue = (bn - rn) / delta + 2;
  else hue = (rn - gn) / delta + 4;
  return warmHue(Math.round(hue * 60));
}

export function StylusGlyph({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <line x1="12" y1="2" x2="12" y2="17" />
      <circle cx="12" cy="19" r="3" fill="currentColor" />
    </svg>
  );
}

export function ListeningRoom({
  beats,
  stageAlbums,
  label,
  contextLabel,
  owner,
  launcher,
  initialIndex = 0,
  initialResume = null,
  onClose,
  onOpenAlbum,
}: {
  beats: Beat[];
  stageAlbums: RecapAlbum[];
  label: string;
  contextLabel: string;
  owner: string;
  launcher: HTMLElement | null;
  initialIndex?: number;
  initialResume?: ResumeSnapshot | null;
  onClose: () => void;
  onOpenAlbum: (album: RecapAlbum, resume: ResumeSnapshot | null) => void;
}) {
  const last = Math.max(0, beats.length - 1);
  const startBeatIndex = initialResume ? initialResume.resumeIndex : initialIndex;
  const [index, setIndex] = useState(() => Math.max(0, Math.min(startBeatIndex, last)));
  const [paused, setPaused] = useState(() => initialResume?.paused ?? false);
  const [interacting, setInteracting] = useState(false);
  const [beatFocused, setBeatFocused] = useState(false);
  const [platterHeld, setPlatterHeld] = useState(false);
  const [tonearmCued, setTonearmCued] = useState(() => initialResume?.tonearmCued ?? true);
  const [rpm, setRpm] = useState<33 | 45>(() => initialResume?.rpm ?? 33);
  const [selectedCrateIndex, setSelectedCrateIndex] = useState<number | null>(() => initialResume?.selectedCrateIndex ?? null);
  const [closing, setClosing] = useState(false);
  const [audition, setAudition] = useState<BeatAudio | null>(() => initialResume?.resolvedClip ?? initialResume?.audition ?? null);
  const [auditionAlbumObj, setAuditionAlbumObj] = useState<RecapAlbum | null>(() => initialResume?.auditionAlbum ?? null);
  const [tappedSlug, setTappedSlug] = useState<string | null>(null);
  const [flashedKey, setFlashedKey] = useState<string | null>(null);
  const [sampledWash, setSampledWash] = useState<{ slug: string; hue: number } | null>(null);
  const [skipArrivalCountUp, setSkipArrivalCountUp] = useState<boolean>(() => Boolean(initialResume));
  const [resumeOffset, setResumeOffset] = useState<{ url: string; sec: number } | null>(() => {
    const sec = initialResume?.clipTimeSec ?? 0;
    const url = initialResume?.resolvedClip?.url ?? initialResume?.audition?.url ?? beats[Math.max(0, Math.min(startBeatIndex, last))]?.audio?.url;
    return sec > 0 && url ? { url, sec } : null;
  });
  const reduced = useReducedMotion();
  const controller = useSiteAudio();
  const audio = useSiteAudioSnapshot();

  const [failedUrls, setFailedUrls] = useState<ReadonlySet<string>>(() => {
    const initial = new Set(initialResume?.failedUrls ?? []);
    const snap = controller.getSnapshot();
    if (snap.owner === owner && snap.status === "error" && snap.errorKind !== "timeout" && snap.clip?.url) {
      initial.add(snap.clip.url);
    }
    return initial;
  });
  const [timedOutUrls, setTimedOutUrls] = useState<ReadonlySet<string>>(() => new Set(initialResume?.timedOutUrls ?? []));

  const roomRef = useRef<HTMLDialogElement>(null);
  const flashTimerRef = useRef<number>(0);

  const resolveAudio = useCallback((clip: BeatAudio | null, ignoreTimeouts = false): BeatAudio | null => {
    if (!clip) return null;
    const candidates = clip.candidates?.length ? clip.candidates : [{ url: clip.url, title: clip.trackTitle }];
    const playable = candidates.find((candidate) => !failedUrls.has(candidate.url) && (ignoreTimeouts || !timedOutUrls.has(candidate.url)));
    if (!playable) return null;
    if (playable.url === clip.url) return clip;
    return {
      ...clip,
      url: playable.url,
      trackTitle: playable.title || clip.trackTitle,
    };
  }, [failedUrls, timedOutUrls]);

  const beat = beats[index] ?? beats[0];
  const nextBeat = beats[index + 1] ?? null;
  const resolvedRackAudio = useMemo(
    () => beat.rackAudio
      ?.map((track) => resolveAudio(track))
      .filter((track): track is BeatAudio => track !== null),
    [beat.rackAudio, resolveAudio],
  );
  const stageFallbackAudio = useMemo(() => {
    for (const album of stageAlbums) {
      const playable = resolveAudio(albumAudio(album));
      if (playable) return playable;
    }
    return null;
  }, [stageAlbums, resolveAudio]);
  const expectsAudio = Boolean(audition || beat.audio || beat.rackAudio?.length);
  const activeAudio = useMemo(() => {
    return resolveAudio(audition)
      ?? resolveAudio(beat.audio)
      ?? resolvedRackAudio?.[0]
      ?? (expectsAudio ? stageFallbackAudio : null);
  }, [resolveAudio, audition, beat.audio, resolvedRackAudio, expectsAudio, stageFallbackAudio]);
  const rackQueue = useMemo(() => {
    if (!resolvedRackAudio?.length) return undefined;
    const seen = new Set<string>();
    const unique: { id: string; url: string }[] = [];
    for (const track of resolvedRackAudio) {
      if (seen.has(track.url)) continue;
      seen.add(track.url);
      unique.push({ id: track.url, url: track.url });
    }
    return unique;
  }, [resolvedRackAudio]);
  const playbackQueue = useMemo(
    () => (rackQueue?.length ? rackQueue : activeAudio ? [{ id: activeAudio.url, url: activeAudio.url }] : []),
    [rackQueue, activeAudio],
  );
  const nowPlaying = resolvedRackAudio?.find((track) => track.url === audio.clip?.url) ?? activeAudio;

  const washAlbum = auditionAlbumObj ?? beat.heroAlbum;
  const activeWashSlug = nowPlaying?.albumSlug || washAlbum?.slug || "default";
  const washHue = sampledWash?.slug === activeWashSlug
    ? sampledWash.hue
    : warmHue(activeWashSlug === "default" ? 20 : albumHue(activeWashSlug));

  const hasAnyAudio = useMemo(
    () => beats.some((item) => item.audio) || stageAlbums.some((album) => album.previewUrl),
    [beats, stageAlbums],
  );

  const muted = audio.muted;
  const canAutoAdvance = !beat.interactive && !reduced;
  const tourPaused = canAutoAdvance && paused;
  const audioPaused = tourPaused || !tonearmCued || platterHeld;
  const audioInterrupted = audio.owner === owner && audio.status === "paused" && !audioPaused;
  const audioBlocked = (audio.owner === owner && audio.status === "blocked") || audioInterrupted;
  const audioFailed = audio.owner === owner && audio.status === "error";

  const retryTarget = nowPlaying ?? activeAudio ?? audition ?? beat.audio;
  const audioAction: "retry" | "play" | null = !muted && !audioPaused && retryTarget
    ? (audioFailed ? "retry" : audioBlocked ? "play" : null)
    : null;
  const playingNow = audio.owner === owner && !muted && audio.status === "playing" && audio.clip?.url === nowPlaying?.url;
  const activeAudioSlug = playingNow ? nowPlaying?.albumSlug ?? null : null;
  const isFinale = index === last || Boolean(beat.interactive);

  const flashKeycap = useCallback((id: string) => {
    setFlashedKey(id);
    window.clearTimeout(flashTimerRef.current);
    flashTimerRef.current = window.setTimeout(() => setFlashedKey(null), 160);
  }, []);

  useEffect(() => () => window.clearTimeout(flashTimerRef.current), []);

  // Claim audio ownership without releasing on Strict Mode re-mount (VisitorRecap releases on close/exit).
  useEffect(() => {
    controller.claim(owner);
  }, [controller, owner]);

  // Dual-deck equal-power crossfade between beats + preload only the single next beat's clip.
  useEffect(() => {
    if (closing || controller.getSnapshot().owner !== owner) return;
    if (audioPaused) {
      controller.pause(owner, 180);
    } else if (activeAudio) {
      const startTimeSec = resumeOffset && resumeOffset.url === activeAudio.url ? resumeOffset.sec : undefined;
      controller.crossfade(owner, { id: activeAudio.url, url: activeAudio.url }, {
        durationMs: beat.interactive ? 520 : crossfadeMs,
        playlist: playbackQueue,
        preloadUrl: nextBeat?.audio?.url,
        startTimeSec,
      });
    } else if (controller.getSnapshot().status !== "error") {
      controller.clear(owner);
    }
  }, [controller, owner, activeAudio, audioPaused, beat.interactive, nextBeat, playbackQueue, closing, resumeOffset]);

  // Subscribe to audio transitions: clear saved resume playhead once playing, and fall back / advance on media error.
  useEffect(() => {
    const unsubscribe = controller.subscribe(() => {
      const snap = controller.getSnapshot();
      if (snap.owner !== owner) return;
      if (snap.status === "playing") {
        setResumeOffset((current) => (current ? null : current));
      } else if (snap.status === "error" && snap.clip?.url) {
        const failedUrl = snap.clip.url;
        const isTimeout = snap.errorKind === "timeout";
        const setter = isTimeout ? setTimedOutUrls : setFailedUrls;
        setter((current) => {
          if (current.has(failedUrl)) return current;
          const next = new Set(current);
          next.add(failedUrl);

          // If a queued Finale/rack track failed, advance immediately to its next candidate or the next rack track
          // instead of restarting the chapter's opening track.
          if (beat.rackAudio?.length) {
            const failedIdx = beat.rackAudio.findIndex((t) =>
              t.url === failedUrl || t.candidates?.some((c) => c.url === failedUrl),
            );
            if (failedIdx >= 0) {
              const ordered = [
                ...beat.rackAudio.slice(failedIdx),
                ...beat.rackAudio.slice(0, failedIdx),
              ];
              for (const entry of ordered) {
                const cands = entry.candidates?.length ? entry.candidates : [{ url: entry.url, title: entry.trackTitle }];
                const replacement = cands.find((c) => !next.has(c.url) && !(isTimeout ? failedUrls : timedOutUrls).has(c.url));
                if (replacement) {
                  setAudition({
                    ...entry,
                    url: replacement.url,
                    trackTitle: replacement.title || entry.trackTitle,
                  });
                  break;
                }
              }
            }
          }
          return next;
        });
      }
    });
    return () => { unsubscribe(); };
  }, [controller, owner, beat.rackAudio, failedUrls, timedOutUrls]);

  // Keep audio playback speed synced with 33/45 RPM turntable switch (true 1.35× analog pitch ratio).
  useEffect(() => {
    if (closing || controller.getSnapshot().owner !== owner) return;
    controller.setPlaybackRate(owner, rpm === 45 ? rpm45Ratio : 1);
  }, [controller, owner, rpm, closing]);

  // Subtle ambient wash sampled from current hero or auditioned artwork.
  useEffect(() => {
    if (!washAlbum) return;
    const src = coverSrc(washAlbum);
    if (!src) return;
    let cancelled = false;
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.decoding = "async";
    img.onload = () => {
      if (cancelled) return;
      try {
        const canvas = document.createElement("canvas");
        canvas.width = 12;
        canvas.height = 12;
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        if (!ctx) return;
        ctx.drawImage(img, 0, 0, 12, 12);
        const { data } = ctx.getImageData(0, 0, 12, 12);
        let r = 0;
        let g = 0;
        let b = 0;
        let w = 0;
        for (let i = 0; i < data.length; i += 4) {
          const lum = data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114;
          const weight = lum > 28 && lum < 230 ? 2 : 0.4;
          r += data[i] * weight;
          g += data[i + 1] * weight;
          b += data[i + 2] * weight;
          w += weight;
        }
        if (w > 0) setSampledWash({ slug: washAlbum.slug, hue: rgbToWarmHue(r / w, g / w, b / w) });
      } catch {
        /* CORS-tainted artwork cleanly keeps its deterministic warm hue. */
      }
    };
    img.src = src;
    return () => { cancelled = true; };
  }, [washAlbum]);

  function onPointerMove(event: PointerEvent<HTMLDialogElement>) {
    if (reduced || event.pointerType !== "mouse") return;
    const dialog = event.currentTarget;
    const x = event.clientX / dialog.clientWidth - 0.5;
    const y = event.clientY / dialog.clientHeight - 0.5;
    dialog.style.setProperty("--px", x.toFixed(3));
    dialog.style.setProperty("--py", y.toFixed(3));
  }

  const unlockBlockedOnInteract = useCallback((target: EventTarget | null) => {
    if (closing || muted || audioPaused || !retryTarget) return;
    const snap = controller.getSnapshot();
    if (snap.owner !== owner || (snap.status !== "blocked" && snap.status !== "paused" && snap.status !== "error")) return;
    if (target instanceof Element && target.closest(
      "button, a, [role='button'], [role='slider'], input, .rc-sleeve, .rc-deck-card, .rc-rack-item, .rc-turntable",
    )) {
      return;
    }
    controller.crossfade(owner, { id: retryTarget.url, url: retryTarget.url }, {
      durationMs: beat.interactive ? 520 : crossfadeMs,
      playlist: playbackQueue,
      preloadUrl: nextBeat?.audio?.url,
      startTimeSec: resumeOffset && resumeOffset.url === retryTarget.url ? resumeOffset.sec : undefined,
      immediate: true,
    });
    if (rpm === 45) controller.setPlaybackRate(owner, rpm45Ratio);
  }, [closing, muted, audioPaused, retryTarget, controller, owner, beat.interactive, playbackQueue, nextBeat, rpm, resumeOffset]);

  const closeWithFade = useCallback(() => {
    if (closing) return;
    setClosing(true);
    controller.setPlaybackRate(owner, 1);
    controller.fadeOut(owner, 250);
  }, [closing, controller, owner]);

  useEffect(() => {
    if (!closing) return;
    const timer = setTimeout(onClose, reduced ? 0 : 250);
    return () => clearTimeout(timer);
  }, [closing, onClose, reduced]);

  const openInCrate = useCallback((album: RecapAlbum) => {
    if (closing) return;
    const clipTimeSec = controller.getCurrentTime(owner) ?? 0;
    controller.setPlaybackRate(owner, 1);
    controller.fadeOut(owner, 250);
    const resumeIndex = nextResumeIndex(index, beats.length, beat.interactive);
    const resume: ResumeSnapshot | null = resumeIndex !== null
      ? {
          resumeIndex,
          paused,
          rpm,
          tonearmCued,
          selectedCrateIndex,
          audition: audition,
          auditionAlbum: auditionAlbumObj,
          resolvedClip: nowPlaying ?? activeAudio,
          failedUrls: [...failedUrls],
          timedOutUrls: [...timedOutUrls],
          clipTimeSec,
        }
      : null;
    onOpenAlbum(album, resume);
  }, [
    closing,
    controller,
    owner,
    index,
    beats.length,
    beat.interactive,
    paused,
    rpm,
    tonearmCued,
    selectedCrateIndex,
    audition,
    auditionAlbumObj,
    nowPlaying,
    activeAudio,
    failedUrls,
    timedOutUrls,
    onOpenAlbum,
  ]);

  const clearClipFailures = useCallback((clip: BeatAudio) => {
    const urls = new Set((clip.candidates?.length ? clip.candidates : [{ url: clip.url }]).map((c) => c.url));
    urls.add(clip.url);
    setFailedUrls((current) => {
      let changed = false;
      const next = new Set(current);
      for (const u of urls) if (next.delete(u)) changed = true;
      return changed ? next : current;
    });
    setTimedOutUrls((current) => {
      let changed = false;
      const next = new Set(current);
      for (const u of urls) if (next.delete(u)) changed = true;
      return changed ? next : current;
    });
  }, []);

  const auditionAlbum = useCallback((album: RecapAlbum) => {
    const raw = albumAudio(album);
    if (!raw) return;
    let clip = resolveAudio(raw, true);
    let shouldReload = false;
    if (!clip) {
      // Explicit cover tap retries an album even if all candidates previously failed.
      clearClipFailures(raw);
      clip = raw;
      shouldReload = true;
    } else if (timedOutUrls.has(clip.url)) {
      const retryUrl = clip.url;
      shouldReload = true;
      setTimedOutUrls((current) => {
        if (!current.has(retryUrl)) return current;
        const next = new Set(current);
        next.delete(retryUrl);
        return next;
      });
    }
    setResumeOffset(null);
    setAudition(clip);
    setAuditionAlbumObj(album);
    if (!tonearmCued) setTonearmCued(true);
    if (!closing && !tourPaused && !platterHeld) {
      controller.crossfade(owner, { id: clip.url, url: clip.url }, {
        durationMs: beat.interactive ? 520 : crossfadeMs,
        playlist: rackQueue?.length ? rackQueue : [{ id: clip.url, url: clip.url }],
        preloadUrl: nextBeat?.audio?.url,
        immediate: true,
        forceReload: shouldReload,
      });
      if (rpm === 45) controller.setPlaybackRate(owner, rpm45Ratio);
    }
  }, [resolveAudio, clearClipFailures, timedOutUrls, tonearmCued, closing, tourPaused, platterHeld, controller, owner, beat.interactive, rackQueue, nextBeat, rpm]);

  const onSleeveTap = useCallback((album: RecapAlbum) => {
    // Cover-only sleeves open immediately on first tap, even on touch devices.
    if (isTouchPrimary() && album.previewUrl && tappedSlug !== album.slug) {
      setTappedSlug(album.slug);
      auditionAlbum(album);
      return;
    }
    openInCrate(album);
  }, [auditionAlbum, openInCrate, tappedSlug]);

  const retryAudio = useCallback(() => {
    if (closing || !retryTarget || audioPaused) return;
    const isMediaRetry = audioAction === "retry";
    if (isMediaRetry) clearClipFailures(retryTarget);
    const targetUrl = isMediaRetry
      ? (retryTarget.candidates?.[0]?.url ?? retryTarget.url)
      : (audio.owner === owner && audio.clip?.url ? audio.clip.url : retryTarget.url);
    controller.crossfade(owner, { id: targetUrl, url: targetUrl }, {
      durationMs: beat.interactive ? 520 : crossfadeMs,
      playlist: playbackQueue,
      preloadUrl: nextBeat?.audio?.url,
      startTimeSec: resumeOffset && resumeOffset.url === targetUrl ? resumeOffset.sec : undefined,
      immediate: true,
      forceReload: isMediaRetry,
    });
    if (rpm === 45) controller.setPlaybackRate(owner, rpm45Ratio);
  }, [closing, retryTarget, audioPaused, audioAction, clearClipFailures, audio.owner, audio.clip, owner, controller, beat.interactive, playbackQueue, nextBeat, rpm, resumeOffset]);

  const toggleMute = useCallback(() => {
    if (closing) return;
    const nextMuted = !audio.muted;
    controller.setMuted(nextMuted);
    if (!nextMuted && retryTarget && !audioPaused && audio.status !== "playing") {
      const wasError = audio.status === "error";
      if (wasError) clearClipFailures(retryTarget);
      const targetUrl = wasError ? (retryTarget.candidates?.[0]?.url ?? retryTarget.url) : retryTarget.url;
      controller.crossfade(owner, { id: targetUrl, url: targetUrl }, {
        durationMs: beat.interactive ? 520 : crossfadeMs,
        playlist: playbackQueue,
        preloadUrl: nextBeat?.audio?.url,
        startTimeSec: resumeOffset && resumeOffset.url === targetUrl ? resumeOffset.sec : undefined,
        immediate: true,
        forceReload: wasError,
      });
      if (rpm === 45) controller.setPlaybackRate(owner, rpm45Ratio);
    }
  }, [closing, audio.muted, audio.status, controller, retryTarget, audioPaused, clearClipFailures, owner, beat.interactive, playbackQueue, nextBeat, rpm, resumeOffset]);

  const onTonearmToggle = useCallback(() => {
    if (closing) return;
    const nextCued = !tonearmCued;
    setTonearmCued(nextCued);
    if (!nextCued) {
      controller.pause(owner, 180);
    } else if (activeAudio && !tourPaused && !platterHeld) {
      controller.crossfade(owner, { id: activeAudio.url, url: activeAudio.url }, {
        durationMs: 180,
        playlist: playbackQueue,
        preloadUrl: nextBeat?.audio?.url,
        startTimeSec: resumeOffset && resumeOffset.url === activeAudio.url ? resumeOffset.sec : undefined,
        immediate: true,
      });
      if (rpm === 45) controller.setPlaybackRate(owner, rpm45Ratio);
    }
  }, [closing, tonearmCued, controller, owner, activeAudio, tourPaused, platterHeld, playbackQueue, nextBeat, rpm, resumeOffset]);

  const toggleTourPause = useCallback(() => {
    if (closing || !canAutoAdvance) return;
    const nextPaused = !paused;
    setPaused(nextPaused);
    if (nextPaused) {
      controller.pause(owner, 180);
    } else if (activeAudio && tonearmCued && !platterHeld) {
      controller.crossfade(owner, { id: activeAudio.url, url: activeAudio.url }, {
        durationMs: 180,
        playlist: playbackQueue,
        preloadUrl: nextBeat?.audio?.url,
        startTimeSec: resumeOffset && resumeOffset.url === activeAudio.url ? resumeOffset.sec : undefined,
        immediate: true,
      });
      if (rpm === 45) controller.setPlaybackRate(owner, rpm45Ratio);
    }
  }, [closing, canAutoAdvance, paused, controller, owner, activeAudio, tonearmCued, platterHeld, playbackQueue, nextBeat, resumeOffset, rpm]);

  const onRpmToggle = useCallback(() => {
    if (closing) return;
    const nextRpm: 33 | 45 = rpm === 33 ? 45 : 33;
    setRpm(nextRpm);
    controller.setPlaybackRate(owner, nextRpm === 45 ? rpm45Ratio : 1);
  }, [closing, rpm, controller, owner]);

  const go = useCallback((next: number, fromGesture = true) => {
    const clamped = Math.max(0, Math.min(next, last));
    if (clamped === index || closing) return;
    setSkipArrivalCountUp(false);
    setResumeOffset(null);
    setTimedOutUrls((current) => (current.size ? new Set() : current));
    setIndex(clamped);
    setAudition(null);
    setAuditionAlbumObj(null);
    setTappedSlug(null);
    setInteracting(false);
    setBeatFocused(false);
    setPlatterHeld(false);
    setSelectedCrateIndex(null);
    setTonearmCued(true);
    setRpm(33);
    controller.setPlaybackRate(owner, 1);
    const targetBeat = beats[clamped];
    const targetAudio = resolveAudio(targetBeat?.audio ?? null, true);
    const targetCanAuto = !targetBeat?.interactive && !reduced;
    const targetPaused = targetCanAuto && paused;
    if (targetAudio && !targetPaused) {
      const targetQueue = targetBeat.rackAudio?.length
        ? targetBeat.rackAudio.map((track) => ({ id: track.url, url: track.url }))
        : [{ id: targetAudio.url, url: targetAudio.url }];
      controller.crossfade(owner, { id: targetAudio.url, url: targetAudio.url }, {
        durationMs: targetBeat.interactive ? 520 : crossfadeMs,
        playlist: targetQueue,
        preloadUrl: beats[clamped + 1]?.audio?.url,
        immediate: fromGesture,
      });
    } else if (!targetAudio) {
      controller.clear(owner);
    }
  }, [index, last, closing, controller, owner, beats, resolveAudio, reduced, paused]);

  useEffect(() => {
    const dialog = roomRef.current;
    dialog?.showModal();
    dialog?.focus({ preventScroll: true });
    return () => {
      dialog?.close();
      if (launcher?.isConnected && !document.querySelector("dialog[open]")) {
        launcher.focus({ preventScroll: true });
      }
    };
  }, [launcher]);

  useEffect(() => {
    const dialog = roomRef.current;
    if (dialog?.open && !dialog.contains(document.activeElement)) {
      dialog.focus({ preventScroll: true });
    }
  }, [index]);

  const onKeyDown = (event: React.KeyboardEvent<HTMLDialogElement>) => {
    const active = document.activeElement;
    if (event.altKey || event.ctrlKey || event.metaKey || active?.closest("input, textarea, select, [contenteditable=true]")) return;

    if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
      event.preventDefault();
      flashKeycap(event.key === "ArrowRight" ? "right" : "left");
      go(index + (event.key === "ArrowRight" ? 1 : -1));
    } else if (event.key.toLowerCase() === "m" && hasAnyAudio) {
      event.preventDefault();
      if (!event.repeat) {
        flashKeycap("m");
        toggleMute();
      }
    } else if (event.key === " " && canAutoAdvance && !active?.closest("button, a, [role=button], [role=slider]")) {
      event.preventDefault();
      if (!event.repeat && !closing) {
        flashKeycap("space");
        toggleTourPause();
      }
    }
  };

  const trackLabel = nowPlaying ? `♪ ${nowPlaying.artistName} — ${nowPlaying.trackTitle}` : null;
  const muteLabel = muted ? "Unmute listening room audio (M)" : "Mute listening room audio (M)";
  const audioTitle = trackLabel ?? (muted ? "Muted" : "Listening room");
  const actionText = audioAction === "retry" ? "Retry preview" : "Play sound";
  const actionShortText = audioAction === "retry" ? "Retry" : "Play";
  const exitText = isFinale ? "Close" : "Skip";

  return (
    <dialog
      ref={roomRef}
      className="rc-room"
      data-closing={closing || undefined}
      data-formation={beat.formation}
      data-audio={hasAnyAudio || undefined}
      onCancel={(event) => {
        event.preventDefault();
        flashKeycap("esc");
        closeWithFade();
      }}
      aria-label={label}
      tabIndex={-1}
      style={{ "--rc-wash-h": washHue } as CSSProperties}
      onPointerMove={onPointerMove}
      onPointerLeave={(event) => {
        event.currentTarget.style.removeProperty("--px");
        event.currentTarget.style.removeProperty("--py");
      }}
      onClickCapture={(event) => unlockBlockedOnInteract(event.target)}
      onKeyDownCapture={(event) => {
        if (event.key === "Enter" || event.key === " ") unlockBlockedOnInteract(event.target);
      }}
      onKeyDown={onKeyDown}
    >
      <div className="rc-wash" aria-hidden="true" />
      <div className="rc-grain" aria-hidden="true" />
      <div className="rc-grooves" aria-hidden="true" />

      {/* Lush 48-sleeve Ocean of Music depth backdrop */}
      <RecapSleeves albums={stageAlbums} beat={beat} />

      <div className="rc-vignette" aria-hidden="true" />

      {/* Named Chapter Progress Rail */}
      <nav className="rc-scrub" aria-label="Listening room chapters">
        {beats.map((item, position) => {
          const state = position < index
            ? "done"
            : position === index
              ? (item.interactive || reduced ? "static" : "run")
              : "todo";
          return (
            <button
              key={item.key}
              type="button"
              aria-current={position === index ? "step" : undefined}
              aria-label={`Chapter ${position + 1} of ${beats.length}: ${item.label}`}
              className="rc-scrub-seg"
              onClick={(event) => {
                go(position);
                if (event.detail > 0) {
                  event.currentTarget.blur();
                  roomRef.current?.focus({ preventScroll: true });
                }
              }}
            >
              <span className="rc-scrub-track">
                <i
                  key={position === index ? `run-${index}` : "idle"}
                  data-state={state}
                  style={
                    state === "run"
                      ? {
                          animationDuration: `${item.durationMs}ms`,
                          animationPlayState: tourPaused || interacting || beatFocused || !tonearmCued ? "paused" : "running",
                        }
                      : undefined
                  }
                  onAnimationEnd={
                    state === "run" && !reduced && !tourPaused && !closing
                      ? () => go(index + 1, false)
                      : undefined
                  }
                />
              </span>
              <span className="rc-scrub-label">{item.label}</span>
            </button>
          );
        })}
      </nav>

      {/* Top Studio Chrome */}
      <header className="rc-chrome-top">
        <div className="rc-brand">
          <StylusGlyph className="rc-brand-needle" />
          <span className="rc-brand-name">albumlog</span>
          <span className="rc-brand-sep" aria-hidden="true">/</span>
          <span className="rc-brand-context">{contextLabel}</span>
          <span className="rc-brand-step num">{index + 1} of {beats.length}</span>
        </div>

        <div className="rc-controls">
          {hasAnyAudio && (
            <div className="rc-audio-group">
              <button
                type="button"
                className="rc-audio-pill"
                data-playing={playingNow || undefined}
                data-muted={muted || undefined}
                onClick={toggleMute}
                aria-label={muteLabel}
                aria-pressed={muted}
              >
                <span className="rc-audio-icon" aria-hidden="true">
                  {playingNow ? (
                    <span className="rc-mini-eq"><i /><i /><i /></span>
                  ) : muted ? (
                    <VolumeX size={15} />
                  ) : (
                    <Volume2 size={15} />
                  )}
                </span>
                <span className="rc-audio-label">{audioTitle}</span>
                {muted && trackLabel && <span className="rc-audio-state">Muted</span>}
                {!muted && !tonearmCued && <span className="rc-audio-state">Arm up</span>}
              </button>

              {audioAction && (
                <button
                  type="button"
                  className="rc-audio-action"
                  onClick={retryAudio}
                  aria-label={actionText}
                >
                  {audioAction === "retry" ? <RotateCw size={13} aria-hidden="true" /> : <Play size={13} aria-hidden="true" />}
                  <span>{actionText}</span>
                </button>
              )}
            </div>
          )}

          {canAutoAdvance && (
            <button
              type="button"
              className="rc-ctrl-btn rc-pause-btn"
              onClick={toggleTourPause}
              aria-label={paused ? "Resume tour (Space)" : "Pause tour (Space)"}
              aria-pressed={paused}
            >
              {paused ? <Play size={15} aria-hidden="true" /> : <Pause size={15} aria-hidden="true" />}
            </button>
          )}

          {hasAnyAudio && (
            <button
              type="button"
              className="rc-ctrl-btn rc-mute-compact"
              onClick={toggleMute}
              aria-label={muteLabel}
              aria-pressed={muted}
            >
              {muted ? <VolumeX size={15} aria-hidden="true" /> : <Volume2 size={15} aria-hidden="true" />}
            </button>
          )}

          <button
            type="button"
            className="rc-exit-btn"
            onClick={closeWithFade}
            aria-label={isFinale ? "Close listening room (Esc)" : "Skip listening room (Esc)"}
          >
            <span>{exitText}</span>
            <kbd className="rc-exit-kbd" aria-hidden="true">Esc</kbd>
            <X size={15} aria-hidden="true" />
          </button>
        </div>
      </header>

      {/* Concise sr-only chapter announcement instead of making the whole animated stage a live region */}
      <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {`Chapter ${index + 1} of ${beats.length}: ${beat.label}`}
      </p>

      {/* Active Chapter Stage */}
      <section
        key={beat.key}
        className="rc-beat"
        onFocus={(event) => {
          if (hasKeyboardFocus(event.target)) setBeatFocused(true);
        }}
        onBlur={(event) => {
          const next = event.relatedTarget as Node | null;
          if (!next || !event.currentTarget.contains(next) || !hasKeyboardFocus(next)) {
            setBeatFocused(false);
          }
        }}
      >
        {beat.render({
          paused: tourPaused,
          reduced,
          skipCountUp: skipArrivalCountUp,
          activeAudioSlug,
          isPlaying: playingNow,
          auditionAlbum,
          openInCrate,
          close: closeWithFade,
          tappedSlug,
          onSleeveTap,
          onInteractChange: setInteracting,
          onPlatterHoldChange: setPlatterHeld,
          selectedCrateIndex,
          onSelectCrateIndex: setSelectedCrateIndex,
          tonearmCued,
          onTonearmToggle,
          rpm,
          onRpmToggle,
        })}
      </section>

      {/* Bottom Navigation & Amber-Flashing Keyboard Keycaps */}
      <footer className="rc-chrome-bottom">
        {hasAnyAudio && (nowPlaying || audioAction) && (
          <div className="rc-mobile-audio-wrap">
            <button
              type="button"
              className="rc-mobile-audio"
              data-playing={playingNow || undefined}
              data-muted={muted || undefined}
              onClick={toggleMute}
              aria-label={muteLabel}
              aria-pressed={muted}
            >
              <span className="rc-audio-icon" aria-hidden="true">
                {playingNow ? (
                  <span className="rc-mini-eq"><i /><i /><i /></span>
                ) : muted ? (
                  <VolumeX size={14} />
                ) : (
                  <Volume2 size={14} />
                )}
              </span>
              <span className="rc-audio-label">{audioTitle}</span>
              {muted && trackLabel && <span className="rc-audio-state">Muted</span>}
            </button>
            {audioAction && (
              <button
                type="button"
                className="rc-mobile-audio-action"
                onClick={retryAudio}
                aria-label={actionText}
              >
                {audioAction === "retry" ? <RotateCw size={13} aria-hidden="true" /> : <Play size={13} aria-hidden="true" />}
                <span>{actionShortText}</span>
              </button>
            )}
          </div>
        )}

        <div className="rc-shortcuts" aria-hidden="true">
          <span>
            <kbd data-pressed={flashedKey === "left" || undefined}>←</kbd>
            <kbd data-pressed={flashedKey === "right" || undefined}>→</kbd>
            step
          </span>
          {canAutoAdvance && (
            <span className="rc-shortcut-pause">
              <kbd data-pressed={flashedKey === "space" || undefined}>Space</kbd>
              {paused ? "resume" : "pause"}
            </span>
          )}
          {hasAnyAudio && (
            <span>
              <kbd data-pressed={flashedKey === "m" || undefined}>M</kbd>
              {muted ? "unmute" : "mute"}
            </span>
          )}
          <span>
            <kbd data-pressed={flashedKey === "esc" || undefined}>Esc</kbd>
            {isFinale ? "close" : "skip"}
          </span>
        </div>

        <div className="rc-step-nav">
          {nextBeat && <span className="rc-up-next">Up next · <b>{nextBeat.label}</b></span>}
          <button
            type="button"
            className="rc-ctrl-btn"
            onClick={(event) => {
              go(index - 1);
              if (event.detail > 0) {
                event.currentTarget.blur();
                roomRef.current?.focus({ preventScroll: true });
              }
            }}
            disabled={index === 0}
            aria-label="Previous chapter"
          >
            <ArrowLeft size={16} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="rc-ctrl-btn"
            onClick={(event) => {
              go(index + 1);
              if (event.detail > 0) {
                event.currentTarget.blur();
                roomRef.current?.focus({ preventScroll: true });
              }
            }}
            disabled={isFinale}
            aria-label="Next chapter"
          >
            <ArrowRight size={16} aria-hidden="true" />
          </button>
        </div>
      </footer>
    </dialog>
  );
}
