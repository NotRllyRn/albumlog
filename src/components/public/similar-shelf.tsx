"use client";

import { Pause, Play, Volume2, VolumeX } from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent, type MutableRefObject } from "react";

import { CoverArt, VinylDisc, artistLine } from "@/components/public/cover-art";
import { useReducedMotion } from "@/components/public/theme";
import type { SimilarAlbumMatch } from "@/components/public/types";
import type { AudioStatus } from "@/lib/site-audio";

const restSheen = { x: 32, y: 24 };

function matchPercent(similarity: number) {
  return Math.max(0, Math.min(100, Math.round(similarity * 100)));
}

function EqBars({ active }: { active: boolean }) {
  return (
    <span className="eq-bars" data-active={active || undefined} aria-hidden="true">
      <span />
      <span />
      <span />
    </span>
  );
}

type AuditionOptions = { immediate?: boolean; source?: "pointer" | "keyboard" | "touch" };

function SimilarSleeveCard({
  match,
  isAuditioning,
  auditionStatus,
  muted,
  pointerArmedRef,
  armFromPointer,
  onAuditionStart,
  onAuditionEnd,
  onToggleTouchAudition,
  onSelect,
}: {
  match: SimilarAlbumMatch;
  isAuditioning: boolean;
  auditionStatus: AudioStatus | null;
  muted: boolean;
  pointerArmedRef: MutableRefObject<boolean>;
  armFromPointer: (clientX: number, clientY: number) => boolean;
  onAuditionStart: (match: SimilarAlbumMatch, options?: AuditionOptions) => void;
  onAuditionEnd: (id: string) => void;
  onToggleTouchAudition: (match: SimilarAlbumMatch) => void;
  onSelect: (match: SimilarAlbumMatch) => void;
}) {
  const scene = useRef<HTMLSpanElement>(null);
  const rig = useRef<HTMLSpanElement>(null);
  const pointerInsideRef = useRef(false);
  const pointerAuditionRequestedRef = useRef(false);
  const [pointerHovered, setPointerHovered] = useState(false);
  const [focusHovered, setFocusHovered] = useState(false);
  const motion = useRef({
    tx: 0, ty: 0, x: 0, y: 0,
    tgx: restSheen.x, tgy: restSheen.y, gx: restSheen.x, gy: restSheen.y,
    frame: 0,
  });
  const reduced = useReducedMotion();

  useEffect(() => {
    const m = motion.current;
    return () => cancelAnimationFrame(m.frame);
  }, []);

  function paint() {
    const m = motion.current;
    rig.current?.style.setProperty("transform", `rotateX(${m.x.toFixed(2)}deg) rotateY(${m.y.toFixed(2)}deg)`);
    scene.current?.style.setProperty("--gx", `${m.gx.toFixed(1)}%`);
    scene.current?.style.setProperty("--gy", `${m.gy.toFixed(1)}%`);
  }

  function step() {
    const m = motion.current;
    m.x += (m.tx - m.x) * 0.16;
    m.y += (m.ty - m.y) * 0.16;
    m.gx += (m.tgx - m.gx) * 0.16;
    m.gy += (m.tgy - m.gy) * 0.16;
    const settled =
      Math.abs(m.tx - m.x) < 0.05 &&
      Math.abs(m.ty - m.y) < 0.05 &&
      Math.abs(m.tgx - m.gx) < 0.2 &&
      Math.abs(m.tgy - m.gy) < 0.2;
    if (settled) {
      m.x = m.tx;
      m.y = m.ty;
      m.gx = m.tgx;
      m.gy = m.tgy;
    }
    paint();
    m.frame = settled ? 0 : requestAnimationFrame(step);
  }

  function aim(clientX: number, clientY: number) {
    if (reduced || !scene.current) return;
    const rect = scene.current.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const nx = Math.max(-1, Math.min(1, ((clientX - rect.left) / rect.width) * 2 - 1));
    const ny = Math.max(-1, Math.min(1, ((clientY - rect.top) / rect.height) * 2 - 1));
    Object.assign(motion.current, { tx: -ny * 11, ty: nx * 13, tgx: 50 + nx * 36, tgy: 50 + ny * 36 });
    if (!motion.current.frame) motion.current.frame = requestAnimationFrame(step);
  }

  function rest() {
    Object.assign(motion.current, { tx: 0, ty: 0, tgx: restSheen.x, tgy: restSheen.y });
    if (!reduced && !motion.current.frame) motion.current.frame = requestAnimationFrame(step);
  }

  const pct = matchPercent(match.similarity);
  const artistsText = artistLine(match.artists);
  const isPlaying = isAuditioning && auditionStatus === "playing";
  const isLoading = isAuditioning && auditionStatus === "loading";
  const isBlocked = isAuditioning && auditionStatus === "blocked";
  const playingAudibly = isPlaying && !muted;
  const isHoveredOrFocused = pointerHovered || focusHovered;
  const hasPreview = Boolean(match.previewUrl);

  return (
    <div
      className="similar-card"
      data-auditioning={isPlaying || undefined}
      data-playing={playingAudibly || undefined}
      data-hovered={isHoveredOrFocused || undefined}
      data-static={reduced || undefined}
    >
      <button
        type="button"
        className="similar-open"
        aria-label={`Open ${match.title} by ${artistsText}, ${pct}% match${match.previewTrackTitle ? `, previews ${match.previewTrackTitle}` : ""}`}
        onPointerEnter={(event) => {
          if (event.pointerType === "touch") return;
          pointerInsideRef.current = true;
          setPointerHovered(true);
          aim(event.clientX, event.clientY);
          if (pointerArmedRef.current) {
            pointerAuditionRequestedRef.current = true;
            onAuditionStart(match, { source: "pointer" });
          } else {
            pointerAuditionRequestedRef.current = false;
          }
        }}
        onPointerMove={(event) => {
          if (event.pointerType === "touch") return;
          aim(event.clientX, event.clientY);
          if (armFromPointer(event.clientX, event.clientY) && !pointerAuditionRequestedRef.current) {
            pointerAuditionRequestedRef.current = true;
            onAuditionStart(match, { source: "pointer" });
          }
        }}
        onPointerLeave={(event) => {
          if (event.pointerType === "touch") return;
          pointerInsideRef.current = false;
          pointerAuditionRequestedRef.current = false;
          setPointerHovered(false);
          rest();
          onAuditionEnd(match.id);
        }}
        onPointerCancel={(event) => {
          if (event.pointerType === "touch") return;
          pointerInsideRef.current = false;
          pointerAuditionRequestedRef.current = false;
          setPointerHovered(false);
          rest();
          onAuditionEnd(match.id);
        }}
        onFocus={(event) => {
          if (event.currentTarget.matches(":focus-visible")) {
            setFocusHovered(true);
            onAuditionStart(match, { immediate: true, source: "keyboard" });
          }
        }}
        onBlur={() => {
          setFocusHovered(false);
          if (!pointerInsideRef.current) {
            rest();
            onAuditionEnd(match.id);
          }
        }}
        onClick={() => onSelect(match)}
      >
        <span ref={scene} className="similar-visual">
          <span ref={rig} className="similar-rig">
            <VinylDisc album={match} className="similar-vinyl" loadLabel={isHoveredOrFocused || isAuditioning} />
            <span className="similar-jacket">
              <CoverArt album={match} artists={match.artists} sizes="(max-width: 719px) 44vw, 220px" thumbWidth={320} />
              <span className="tilt-sheen" aria-hidden="true" />
            </span>
          </span>
        </span>
        <span className="similar-meta">
          <span className="similar-title" title={match.title}>{match.title}</span>
          <span className="similar-meta-sub">
            <span className="similar-sub">
              {isPlaying && match.previewTrackTitle ? (
                <span className="similar-track-now">
                  {muted ? "Muted · " : ""}{match.previewTrackTitle}
                </span>
              ) : isBlocked ? (
                <span className="similar-no-preview">Tap to enable audio</span>
              ) : isAuditioning && auditionStatus === "error" ? (
                <span className="similar-no-preview">Preview unavailable</span>
              ) : isLoading && match.previewTrackTitle ? (
                <span className="similar-no-preview">Loading…</span>
              ) : !hasPreview && isHoveredOrFocused ? (
                <span className="similar-no-preview">No preview</span>
              ) : artistsText}
            </span>
            <span className="similar-match num" data-active={isPlaying || undefined}>
              {isPlaying
                ? (muted ? <VolumeX size={11} aria-hidden="true" /> : <EqBars active />)
                : hasPreview && <Volume2 size={10} className="similar-has-audio" aria-hidden="true" />}
              {pct}%
            </span>
          </span>
        </span>
      </button>

      {hasPreview && (
        <button
          type="button"
          className="similar-touch-play"
          data-active={isPlaying || undefined}
          aria-pressed={isPlaying}
          aria-label={`${isPlaying ? "Pause" : "Preview"} ${match.previewTrackTitle ?? match.title}`}
          onClick={() => onToggleTouchAudition(match)}
        >
          {isPlaying ? <Pause size={14} aria-hidden="true" /> : <Play size={14} aria-hidden="true" />}
        </button>
      )}
    </div>
  );
}

export function SimilarShelf({
  matches,
  loading,
  error,
  onRetry,
  auditionId,
  auditionStatus,
  muted,
  pointerArmedRef,
  armOriginRef,
  onAuditionStart,
  onAuditionEnd,
  onToggleTouchAudition,
  onEnableAudio,
  onSelect,
}: {
  matches: SimilarAlbumMatch[];
  loading: boolean;
  error: boolean;
  onRetry: () => void;
  auditionId: string | null;
  auditionStatus: AudioStatus | null;
  muted: boolean;
  pointerArmedRef: MutableRefObject<boolean>;
  armOriginRef: MutableRefObject<{ x: number; y: number } | null>;
  onAuditionStart: (match: SimilarAlbumMatch, options?: AuditionOptions) => void;
  onAuditionEnd: (id: string) => void;
  onToggleTouchAudition: (match: SimilarAlbumMatch) => void;
  onEnableAudio: () => void;
  onSelect: (match: SimilarAlbumMatch) => void;
}) {
  if (!loading && !error && matches.length === 0) return null;

  const activeMatch = auditionId ? matches.find((item) => item.id === auditionId) ?? null : null;
  const hasAnyPreview = matches.some((item) => Boolean(item.previewUrl));
  const isPlaying = Boolean(activeMatch && auditionStatus === "playing");
  const isBlocked = Boolean(activeMatch && auditionStatus === "blocked");
  const isLoading = Boolean(activeMatch && auditionStatus === "loading");

  function armFromPointer(clientX: number, clientY: number) {
    if (pointerArmedRef.current) return true;
    const origin = armOriginRef.current;
    if (!origin) {
      armOriginRef.current = { x: clientX, y: clientY };
      return false;
    }
    if (Math.hypot(clientX - origin.x, clientY - origin.y) >= 4) {
      pointerArmedRef.current = true;
      armOriginRef.current = null;
      return true;
    }
    return false;
  }

  function onGridKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    const target = event.target as HTMLElement;
    const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>(".similar-open")];
    const card = target.closest(".similar-card");
    const index = buttons.findIndex((button) => button === target || (card !== null && button.closest(".similar-card") === card));
    if (index < 0) return;
    const next = buttons[index + (event.key === "ArrowRight" ? 1 : -1)];
    if (!next) return;
    event.preventDefault();
    event.stopPropagation();
    next.focus();
  }

  return (
    <section
      className="similar-shelf"
      aria-label="Similar albums"
      onPointerMove={(event) => {
        if (event.pointerType !== "touch") armFromPointer(event.clientX, event.clientY);
      }}
      onPointerLeave={(event) => {
        if (event.pointerType !== "touch") {
          pointerArmedRef.current = true;
          armOriginRef.current = null;
        }
      }}
    >
      <div className="similar-header">
        <h3 className="similar-eyebrow">Similar in the crate</h3>
        <div className="similar-status">
          {isPlaying && activeMatch?.previewTrackTitle ? (
            <span className="similar-audition-pill" data-playing={!muted || undefined}>
              {muted ? <VolumeX size={13} aria-hidden="true" /> : <EqBars active />}
              <span className="similar-audition-label">
                {muted ? "Muted" : "Auditioning"} · {activeMatch.previewTrackTitle}
              </span>
            </span>
          ) : isBlocked ? (
            <button type="button" className="similar-enable-btn" onClick={onEnableAudio}>
              <Volume2 size={13} aria-hidden="true" />
              <span>Tap to enable audio</span>
            </button>
          ) : isLoading ? (
            <span className="similar-hint">Loading preview…</span>
          ) : !loading && !error && (
            <>
              <span className="similar-hint similar-hint-pointer">
                {hasAnyPreview ? "Hover to audition · Click to open" : "Click to open"}
              </span>
              <span className="similar-hint similar-hint-touch">
                {hasAnyPreview ? "Tap cover to open · Play to audition" : "Tap to open"}
              </span>
            </>
          )}
        </div>
      </div>

      {loading ? (
        <div className="similar-grid" aria-busy="true">
          <span className="sr-only">Loading similar albums</span>
          {[0, 1, 2, 3].map((slot) => (
            <div key={slot} className="similar-skeleton" aria-hidden="true">
              <div className="similar-skeleton-art" />
              <div className="similar-skeleton-line" />
              <div className="similar-skeleton-line short" />
            </div>
          ))}
        </div>
      ) : error ? (
        <div className="similar-error-bar" role="status">
          <span>Couldn’t load similar albums</span>
          <span aria-hidden="true">·</span>
          <button type="button" className="similar-retry-btn" onClick={onRetry}>Retry</button>
        </div>
      ) : (
        <div className="similar-grid" onKeyDown={onGridKeyDown}>
          {matches.map((match) => (
            <SimilarSleeveCard
              key={match.id}
              match={match}
              isAuditioning={auditionId === match.id}
              auditionStatus={auditionId === match.id ? auditionStatus : null}
              muted={muted}
              pointerArmedRef={pointerArmedRef}
              armFromPointer={armFromPointer}
              onAuditionStart={onAuditionStart}
              onAuditionEnd={onAuditionEnd}
              onToggleTouchAudition={onToggleTouchAudition}
              onSelect={onSelect}
            />
          ))}
        </div>
      )}
    </section>
  );
}
