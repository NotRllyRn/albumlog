"use client";

import { ArrowLeft, ArrowRight, Pause, Play, RotateCw, Volume2, VolumeX, X } from "lucide-react";
import { usePathname, useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent } from "react";

import { openAlbumEvent } from "@/components/public/catalog";
import { albumHue, coverSrc } from "@/components/public/cover-art";
import { useSiteAudio, useSiteAudioSnapshot } from "@/components/public/site-audio";
import { isTouchPrimary, useReducedMotion } from "@/components/public/theme";
import { albumAudio, crossfadeMs, type Beat, type BeatAudio, type RecapAlbum } from "./recap-model";
import { RecapSleeves } from "./recap-sleeves";

/** Avoid violet/lavender hues in ambient darkroom washes; shift into warm editorial tones. */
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

export function ListeningRoom({
  beats,
  stageAlbums,
  label,
  contextLabel,
  owner,
  launcher,
  onClose,
}: {
  beats: Beat[];
  stageAlbums: RecapAlbum[];
  label: string;
  contextLabel: string;
  owner: string;
  launcher: HTMLElement | null;
  onClose: () => void;
}) {
  const [index, setIndex] = useState(0);
  const [paused, setPaused] = useState(false);
  const [closing, setClosing] = useState(false);
  const [audition, setAudition] = useState<BeatAudio | null>(null);
  const [tappedSlug, setTappedSlug] = useState<string | null>(null);
  const [litSleeveId, setLitSleeveId] = useState<string | null>(null);
  const [sampledWash, setSampledWash] = useState<{ slug: string; hue: number } | null>(null);

  const roomRef = useRef<HTMLDialogElement>(null);

  const reduced = useReducedMotion();
  const controller = useSiteAudio();
  const audio = useSiteAudioSnapshot();
  const router = useRouter();
  const pathname = usePathname();

  const beat = beats[index] ?? beats[0];
  const nextBeat = beats[index + 1] ?? null;
  const activeAudio = beat.interactive && audition ? audition : beat.audio;
  const rackQueue = useMemo(() => beat.rackAudio?.map(track => ({ id: track.url, url: track.url })), [beat.rackAudio]);
  const nowPlaying = beat.rackAudio?.find(track => track.url === audio.clip?.url) ?? activeAudio;
  const activeWashSlug = (beat.interactive && nowPlaying?.albumSlug) || beat.heroAlbum?.slug || "default";
  const washHue = sampledWash?.slug === activeWashSlug
    ? sampledWash.hue
    : warmHue(activeWashSlug === "default" ? 16 : albumHue(activeWashSlug));
  const hasAnyAudio = useMemo(
    () => beats.some((item) => item.audio) || stageAlbums.some((album) => album.previewUrl),
    [beats, stageAlbums],
  );
  const muted = audio.muted;
  const audioBlocked = audio.owner === owner && audio.status === "blocked";
  const audioFailed = audio.owner === owner && audio.status === "error";
  const canAutoAdvance = !beat.interactive && !reduced;
  const tourPaused = canAutoAdvance && paused;
  const audioAction: "retry" | "play" | null = !muted && !tourPaused
    ? (audioFailed ? "retry" : audioBlocked ? "play" : null)
    : null;
  const retryTarget = nowPlaying ?? activeAudio;
  const playingNow = audio.owner === owner && !muted && audio.status === "playing" && audio.clip?.url === nowPlaying?.url;
  const activeAudioSlug = playingNow ? nowPlaying?.albumSlug ?? null : null;

  // Claim audio ownership and release cleanly if unmounted without fadeOut.
  useEffect(() => {
    controller.claim(owner);
    return () => controller.release(owner);
  }, [controller, owner]);

  // Dual-deck equal-power crossfade between beats + preload only the single next beat's clip.
  useEffect(() => {
    if (closing || controller.getSnapshot().owner !== owner) return;
    if (tourPaused) controller.pause(owner);
    else if (activeAudio) {
      controller.crossfade(owner, { id: activeAudio.url, url: activeAudio.url }, {
        durationMs: beat.interactive ? 520 : crossfadeMs,
        playlist: rackQueue,
        preloadUrl: nextBeat?.audio?.url,
      });
    } else controller.clear(owner);
  }, [controller, owner, activeAudio, tourPaused, beat.interactive, nextBeat, rackQueue, closing]);

  // Subtle ambient wash tinted from the current hero album artwork (canvas sampling with deterministic fallback).
  useEffect(() => {
    const hero = beat.heroAlbum;
    if (!hero) return;
    const src = coverSrc(hero);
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
        if (w > 0) setSampledWash({ slug: hero.slug, hue: rgbToWarmHue(r / w, g / w, b / w) });
      } catch {
        /* CORS-tainted artwork cleanly keeps its deterministic warm hue. */
      }
    };
    img.src = src;
    return () => { cancelled = true; };
  }, [beat.heroAlbum]);

  function onPointerMove(event: PointerEvent<HTMLDialogElement>) {
    if (reduced || event.pointerType !== "mouse") return;
    const dialog = event.currentTarget;
    const x = event.clientX / dialog.clientWidth - 0.5;
    const y = event.clientY / dialog.clientHeight - 0.5;
    dialog.style.setProperty("--px", x.toFixed(3));
    dialog.style.setProperty("--py", y.toFixed(3));
  }

  const closeWithFade = useCallback(() => {
    if (closing) return;
    setClosing(true);
    controller.fadeOut(owner, 250);
  }, [closing, controller, owner]);

  useEffect(() => {
    if (!closing) return;
    const timer = setTimeout(onClose, reduced ? 0 : 250);
    return () => clearTimeout(timer);
  }, [closing, onClose, reduced]);

  const openInCrate = useCallback((album: RecapAlbum) => {
    if (closing) return;
    controller.fadeOut(owner, 250);
    onClose();
    if (pathname === "/") {
      window.dispatchEvent(new CustomEvent(openAlbumEvent, { detail: { slug: album.slug, album } }));
    } else {
      router.push(`/?album=${encodeURIComponent(album.slug)}`);
    }
  }, [closing, controller, owner, onClose, pathname, router]);

  const auditionAlbum = useCallback((album: RecapAlbum) => {
    const clip = albumAudio(album);
    if (clip) setAudition(clip);
  }, []);

  const onSleeveTap = useCallback((album: RecapAlbum) => {
    if (isTouchPrimary() && album.previewUrl && tappedSlug !== album.slug) {
      setTappedSlug(album.slug);
      auditionAlbum(album);
      return;
    }
    openInCrate(album);
  }, [auditionAlbum, openInCrate, tappedSlug]);

  const retryAudio = useCallback(() => {
    if (closing || !retryTarget || tourPaused) return;
    controller.unlockDecks(owner);
    controller.crossfade(owner, { id: retryTarget.url, url: retryTarget.url }, {
      durationMs: beat.interactive ? 520 : crossfadeMs,
      playlist: rackQueue,
      preloadUrl: nextBeat?.audio?.url,
    });
  }, [closing, retryTarget, tourPaused, controller, owner, beat.interactive, rackQueue, nextBeat]);

  const toggleMute = useCallback(() => {
    if (closing) return;
    const nextMuted = !audio.muted;
    controller.setMuted(nextMuted);
    if (!nextMuted && (audioFailed || audioBlocked) && retryTarget && !tourPaused) {
      controller.unlockDecks(owner);
      controller.crossfade(owner, { id: retryTarget.url, url: retryTarget.url }, {
        durationMs: beat.interactive ? 520 : crossfadeMs,
        playlist: rackQueue,
        preloadUrl: nextBeat?.audio?.url,
      });
    }
  }, [closing, audio.muted, controller, audioFailed, audioBlocked, retryTarget, tourPaused, owner, beat.interactive, rackQueue, nextBeat]);

  const last = beats.length - 1;
  const go = useCallback((next: number) => {
    const clamped = Math.max(0, Math.min(next, last));
    if (clamped === index || closing) return;
    setIndex(clamped);
    setAudition(null);
    setTappedSlug(null);
    setLitSleeveId(null);
  }, [index, last, closing]);

  useEffect(() => {
    const dialog = roomRef.current;
    dialog?.showModal();
    dialog?.focus({ preventScroll: true });
    return () => {
      dialog?.close();
      if (launcher?.isConnected && !document.querySelector("dialog[open]")) launcher.focus({ preventScroll: true });
    };
  }, [launcher]);

  useEffect(() => {
    const dialog = roomRef.current;
    if (dialog?.open && !dialog.contains(document.activeElement)) dialog.focus({ preventScroll: true });
  }, [index]);

  const onKeyDown = (event: React.KeyboardEvent<HTMLDialogElement>) => {
    const active = document.activeElement;
    if (event.altKey || event.ctrlKey || event.metaKey || active?.closest("input, textarea, select, [contenteditable=true]")) return;
    if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
      event.preventDefault();
      go(index + (event.key === "ArrowRight" ? 1 : -1));
    } else if (event.key.toLowerCase() === "m" && hasAnyAudio) {
      event.preventDefault();
      if (!event.repeat) toggleMute();
    } else if (event.key === " " && canAutoAdvance && !active?.closest("button, a, [role=button]")) {
      event.preventDefault();
      if (!event.repeat && !closing) setPaused(current => !current);
    }
  };

  const trackLabel = nowPlaying ? `♪ ${nowPlaying.artistName} — ${nowPlaying.trackTitle}` : null;
  const muteLabel = muted ? "Unmute listening room audio (M)" : "Mute listening room audio (M)";
  const audioTitle = trackLabel ?? (muted ? "Muted" : "Listening room");
  const actionText = audioAction === "retry" ? "Retry preview" : "Play preview";
  const actionShortText = audioAction === "retry" ? "Retry" : "Play";

  return (
    <dialog
      ref={roomRef}
      className="rc-room"
      data-closing={closing || undefined}
      onCancel={event => { event.preventDefault(); closeWithFade(); }}
      aria-label={label}
      tabIndex={-1}
      data-formation={beat.formation}
      data-audio={hasAnyAudio || undefined}
      style={{ "--rc-wash-h": washHue } as CSSProperties}
      onPointerMove={onPointerMove}
      onPointerLeave={event => {
        event.currentTarget.style.removeProperty("--px");
        event.currentTarget.style.removeProperty("--py");
      }}
      onKeyDown={onKeyDown}
    >
      <div className="rc-wash" aria-hidden="true" />
      <div className="rc-grain" aria-hidden="true" />
      <div className="rc-vignette" aria-hidden="true" />

      <div className="rc-grooves" aria-hidden="true" />
      <RecapSleeves albums={stageAlbums} beat={beat} litId={litSleeveId} />

      <nav className="rc-scrub" aria-label="Recap chapters">
        {beats.map((item, position) => {
          const state = position < index ? "done"
            : position === index ? (item.interactive || reduced ? "static" : "run") : "todo";
          return (
            <button
              key={item.key}
              type="button"
              aria-current={position === index ? "step" : undefined}
              aria-label={`Chapter ${position + 1} of ${beats.length}: ${item.label}`}
              className="rc-scrub-seg"
              onClick={() => go(position)}
            >
              <span className="rc-scrub-track">
                <i
                  key={position === index ? `run-${index}` : "idle"}
                  data-state={state}
                  style={
                    state === "run"
                      ? { animationDuration: `${item.durationMs}ms`, animationPlayState: tourPaused ? "paused" : "running" }
                      : undefined
                  }
                  onAnimationEnd={state === "run" && !reduced && !tourPaused && !closing ? () => go(index + 1) : undefined}
                />
              </span>
              <span className="rc-scrub-label">{item.label}</span>
            </button>
          );
        })}
      </nav>

      <header className="rc-chrome-top">
        <div className="rc-brand">
          <span className="rc-brand-dot" aria-hidden="true" />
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
                <span className="rc-audio-label">
                  {audioTitle}
                </span>
                {muted && trackLabel && <span className="rc-audio-state">Muted</span>}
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
              onClick={() => setPaused((current) => !current)}
              aria-label={paused ? "Resume tour (Space)" : "Pause tour (Space)"}
              aria-pressed={paused}
            >
              {paused ? <Play size={16} aria-hidden="true" /> : <Pause size={16} aria-hidden="true" />}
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
              {muted ? <VolumeX size={16} aria-hidden="true" /> : <Volume2 size={16} aria-hidden="true" />}
            </button>
          )}
          <button
            type="button"
            className="rc-exit-btn"
            onClick={closeWithFade}
            aria-label="Close listening room (Esc)"
          >
            <X size={16} aria-hidden="true" />
            <span>Close</span>
          </button>
        </div>
      </header>

      {/* Edge click zones on non-interactive beats for effortless stepping */}
      {!beat.interactive && (
        <>
          <button type="button" className="rc-edge-tap rc-edge-prev" tabIndex={-1} aria-hidden="true" onClick={() => go(index - 1)} />
          <button type="button" className="rc-edge-tap rc-edge-next" tabIndex={-1} aria-hidden="true" onClick={() => go(index + 1)} />
        </>
      )}

      {/* Active beat editorial canvas */}
      <section key={beat.key} className="rc-beat" aria-live="polite">
        {beat.render({
          paused: tourPaused,
          activeAudioSlug,
          isPlaying: playingNow,
          auditionAlbum,
          openInCrate,
          close: closeWithFade,
          tappedSlug,
          onSleeveTap,
          lightSleeve: setLitSleeveId,
        })}
      </section>

      {/* Bottom navigation & quiet keyboard keycaps */}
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
              <span className="rc-audio-label">
                {audioTitle}
              </span>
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
          <span><kbd>←</kbd><kbd>→</kbd> step</span>
          {canAutoAdvance && <span className="rc-shortcut-pause"><kbd>Space</kbd> {paused ? "resume" : "pause"}</span>}
          {hasAnyAudio && <span><kbd>M</kbd> {muted ? "unmute" : "mute"}</span>}
          <span><kbd>Esc</kbd> close</span>
        </div>

        <div className="rc-step-nav">
          {nextBeat && <span className="rc-up-next">Up next · <b>{nextBeat.label}</b></span>}
          <button
            type="button"
            className="rc-ctrl-btn"
            onClick={() => go(index - 1)}
            disabled={index === 0}
            aria-label="Previous chapter"
          >
            <ArrowLeft size={16} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="rc-ctrl-btn"
            onClick={() => go(index + 1)}
            disabled={Boolean(beat.interactive) || index === last}
            aria-label="Next chapter"
          >
            <ArrowRight size={16} aria-hidden="true" />
          </button>
        </div>
      </footer>
    </dialog>
  );
}
