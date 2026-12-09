"use client";

import { ArrowRight } from "lucide-react";
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";

import { artistLine, CoverArt, coverSrc } from "@/components/public/cover-art";
import { isTouchPrimary } from "@/components/public/theme";
import { formatRating } from "@/lib/catalog-filters";
import { rpm45Ratio, type RecapAlbum } from "./recap-model";

const HOVER_AUDITION_DELAY_MS = 180;
/** Base platter angular velocity at 33⅓ RPM (deg/sec). 45 RPM scales by exact 1.35× ratio. */
const BASE_DEG_PER_SEC = 93;

/**
 * Chapter 2: Editorial amber-ruled index list (kicker + heading + lede anchored together)
 * paired with a 3D spring-whipping sleeve stack.
 * Hovering or focusing any row whips that sleeve forward, slides out its grooved vinyl, and
 * auditions its preview after a 180ms hover-intent delay on desktop.
 * Clicking opens notes (and returning from notes brings the user right back to this chapter).
 */
export function CrateFlipDeck({
  kicker,
  title,
  lede,
  albums,
  initialSelectedIndex = 0,
  selectedIndex: controlledIndex,
  onSelectIndex,
  showNewBadge = false,
  activeAudioSlug,
  auditionAlbum,
  openInCrate,
}: {
  kicker: string;
  title: string;
  lede: ReactNode;
  albums: RecapAlbum[];
  initialSelectedIndex?: number;
  selectedIndex?: number | null;
  onSelectIndex?: (index: number) => void;
  showNewBadge?: boolean;
  activeAudioSlug: string | null;
  auditionAlbum: (album: RecapAlbum) => void;
  openInCrate: (album: RecapAlbum) => void;
}) {
  const [localIndex, setLocalIndex] = useState(initialSelectedIndex);
  const hoverTimerRef = useRef<number>(0);

  useEffect(() => () => window.clearTimeout(hoverTimerRef.current), []);

  const effectiveIndex = controlledIndex ?? localIndex;
  const clampedIndex = Math.max(0, Math.min(effectiveIndex, Math.max(0, albums.length - 1)));
  const frontAlbum = albums[clampedIndex] ?? null;

  const commitIndex = (idx: number) => {
    setLocalIndex(idx);
    onSelectIndex?.(idx);
  };

  const selectRow = (idx: number, shouldAudition: boolean) => {
    window.clearTimeout(hoverTimerRef.current);
    commitIndex(idx);
    const album = albums[idx];
    if (shouldAudition && album?.previewUrl) auditionAlbum(album);
  };

  const scheduleHoverAudition = (idx: number) => {
    commitIndex(idx);
    window.clearTimeout(hoverTimerRef.current);
    const album = albums[idx];
    if (!album?.previewUrl) return;
    hoverTimerRef.current = window.setTimeout(() => {
      auditionAlbum(album);
    }, HOVER_AUDITION_DELAY_MS);
  };

  return (
    <div className="rc-spins">
      <div className="rc-spins-grid">
        <div className="rc-spins-left">
          <p className="rc-kicker">{kicker}</p>
          <h2 className="rc-chapter-title rc-rise">{title}</h2>
          <p className="rc-chapter-lead rc-spins-lead rc-rise rc-d1">{lede}</p>

          <div
            className="rc-crate-list rc-rise rc-d2"
            role="list"
            onMouseLeave={() => window.clearTimeout(hoverTimerRef.current)}
          >
            {albums.map((album, idx) => {
              const isSelected = idx === clampedIndex;
              const isAuditioning = activeAudioSlug === album.slug;
              const score = formatRating(album.rating);
              return (
                <div key={album.id} role="listitem">
                  <button
                    type="button"
                    className="rc-crate-row"
                    data-selected={isSelected || undefined}
                    data-playing={isAuditioning || undefined}
                    aria-current={isSelected ? "true" : undefined}
                    onMouseEnter={() => { if (!isTouchPrimary()) scheduleHoverAudition(idx); }}
                    onFocus={() => { if (!isTouchPrimary()) scheduleHoverAudition(idx); }}
                    onBlur={() => window.clearTimeout(hoverTimerRef.current)}
                    onClick={() => {
                      if (isTouchPrimary() && !isSelected) {
                        selectRow(idx, true);
                        return;
                      }
                      openInCrate(album);
                    }}
                  >
                    <span className="rc-crate-index num">{String(idx + 1).padStart(2, "0")}</span>
                    <span className="rc-crate-row-main">
                      <span className="rc-crate-row-title-wrap">
                        <span className="rc-crate-row-title">{album.title}</span>
                        {showNewBadge && idx === 0 && <span className="rc-badge-new">New</span>}
                      </span>
                      <span className="rc-crate-row-meta">
                        {artistLine(album.artists)}
                        {album.releaseYear ? ` · ${album.releaseYear}` : ""}
                      </span>
                    </span>
                    {score && <span className="rc-crate-row-score num">{score}</span>}
                  </button>
                </div>
              );
            })}
          </div>
        </div>

        <div className="rc-deck-stage rc-rise rc-d2" aria-label="Stacked record sleeves">
          <div className="rc-deck-cards">
            {albums.map((album, idx) => {
              const offset = (idx - clampedIndex + albums.length) % albums.length;
              const isFront = offset === 0;
              const z = albums.length - offset;
              const tx = -offset * 22;
              const ty = offset * 12;
              const rot = isFront ? -3 : -10 - offset * 2.5;
              const scale = Math.max(0.78, 1 - offset * 0.065);
              const opacity = isFront ? 1 : Math.max(0.42, 0.86 - offset * 0.16);
              const labelSrc = coverSrc(album);
              return (
                <button
                  key={album.id}
                  type="button"
                  className="rc-deck-card"
                  data-front={isFront || undefined}
                  aria-label={isFront ? `Open ${album.title} notes` : `Bring ${album.title} to front and audition`}
                  style={{
                    zIndex: z,
                    opacity,
                    transform: `translate3d(${tx}px, ${ty}px, ${-offset * 36}px) rotate(${rot}deg) scale(${scale})`,
                  } as CSSProperties}
                  onClick={() => {
                    if (isFront) openInCrate(album);
                    else selectRow(idx, true);
                  }}
                >
                  <span className="rc-deck-vinyl" aria-hidden="true">
                    {labelSrc && (
                      <span
                        className="rc-deck-vinyl-art"
                        style={{ backgroundImage: `url("${labelSrc.replace(/["\\\n]/g, encodeURIComponent)}")` }}
                      />
                    )}
                  </span>
                  <span className="rc-deck-sleeve">
                    <CoverArt album={album} artists={album.artists} sizes="320px" eager />
                  </span>
                </button>
              );
            })}
          </div>
          {frontAlbum && (
            <p className="rc-deck-caption">
              <strong>{frontAlbum.title}</strong> — {artistLine(frontAlbum.artists)}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * Chapter 3 / Peak Spotlight: Audio-wired interactive turntable.
 * - Lifting the tonearm softly fades out audio & coasts the platter to a stop; dropping fades playback back in.
 * - Toggling 33 / 45 RPM shifts audio playbackRate by the true 1.35× analog ratio (pitch-shifted, not time-stretched)
 *   AND matches platter spin speed using elapsed-time (dt) physics so 60Hz and 120Hz screens spin identically.
 * - Holding/dragging the platter pauses audio while held still and releases with smooth inertia.
 */
export function TurntableDeck({
  badge,
  album,
  note,
  variant = "repeat",
  paused,
  reduced,
  tonearmCued,
  onTonearmToggle,
  rpm,
  onRpmToggle,
  openInCrate,
  onInteractChange,
  onPlatterHoldChange,
}: {
  badge: string;
  album: RecapAlbum;
  note: string;
  variant?: "repeat" | "peak";
  paused: boolean;
  reduced: boolean;
  tonearmCued: boolean;
  onTonearmToggle: () => void;
  rpm: 33 | 45;
  onRpmToggle: () => void;
  openInCrate: (album: RecapAlbum) => void;
  onInteractChange: (interacting: boolean) => void;
  onPlatterHoldChange?: (held: boolean) => void;
}) {
  const [angleReadout, setAngleReadout] = useState(0);

  const discRef = useRef<HTMLDivElement>(null);
  const angleRef = useRef(0);
  const velRef = useRef(BASE_DEG_PER_SEC);
  const draggingRef = useRef(false);
  const lastPointerAngleRef = useRef(0);
  const lastPointerTimeRef = useRef(0);

  const score = formatRating(album.rating);
  const labelSrc = coverSrc(album);
  const targetDegPerSec = rpm === 45 ? BASE_DEG_PER_SEC * rpm45Ratio : BASE_DEG_PER_SEC;

  useEffect(() => () => {
    if (draggingRef.current) {
      draggingRef.current = false;
      onPlatterHoldChange?.(false);
      onInteractChange(false);
    }
  }, [onInteractChange, onPlatterHoldChange]);

  useEffect(() => {
    if (reduced) return;
    let raf = 0;
    let lastTime = performance.now();
    const tick = (now: number) => {
      const dt = Math.min(0.05, Math.max(0, (now - lastTime) / 1000));
      lastTime = now;
      if (!draggingRef.current) {
        const desired = tonearmCued && !paused ? targetDegPerSec : 0;
        const alpha = 1 - Math.exp(-dt * 3.8);
        velRef.current += (desired - velRef.current) * alpha;
        angleRef.current = (angleRef.current + velRef.current * dt + 360) % 360;
      }
      if (discRef.current) {
        discRef.current.style.transform = `rotate(${angleRef.current.toFixed(2)}deg)`;
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [tonearmCued, paused, reduced, targetDegPerSec]);

  const pointerAngle = (clientX: number, clientY: number) => {
    const disc = discRef.current;
    if (!disc) return 0;
    const rect = disc.getBoundingClientRect();
    return Math.atan2(clientY - (rect.top + rect.height / 2), clientX - (rect.left + rect.width / 2)) * (180 / Math.PI);
  };

  return (
    <div className="rc-repeat-grid" data-variant={variant}>
      <div className="rc-repeat-copy">
        <span className="rc-pill-repeat" data-variant={variant}>{badge}</span>
        {variant === "peak" && score && (
          <p className="rc-peak-hero-score num rc-rise">
            {score}<span>/100</span>
          </p>
        )}
        <h2 className="rc-repeat-title rc-rise">{album.title}</h2>
        <p className="rc-repeat-artist rc-rise rc-d1">
          {artistLine(album.artists)}
          {album.releaseYear ? ` · ${album.releaseYear}` : ""}
        </p>
        {variant === "repeat" && score && (
          <p className="rc-repeat-score num rc-rise rc-d1">{score}/100</p>
        )}
        <p className="rc-repeat-note rc-rise rc-d2">{note}</p>

        <div className="rc-repeat-controls rc-rise rc-d2">
          <button
            type="button"
            className="rc-turntable-btn"
            data-active={tonearmCued || undefined}
            onClick={onTonearmToggle}
          >
            {tonearmCued ? "Lift tonearm" : "Drop tonearm"}
          </button>
          <button
            type="button"
            className="rc-turntable-btn num"
            data-active={rpm === 45 || undefined}
            aria-pressed={rpm === 45}
            aria-label="45 RPM speed"
            onClick={onRpmToggle}
          >
            {rpm} RPM
          </button>
          <button type="button" className="rc-text-link rc-repeat-inspect" onClick={() => openInCrate(album)}>
            Inspect notes <ArrowRight size={14} aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="rc-turntable-stage rc-rise rc-d1">
        <button
          type="button"
          className="rc-repeat-jacket"
          onClick={() => openInCrate(album)}
          aria-label={`Open ${album.title} sleeve and notes`}
        >
          <CoverArt album={album} artists={album.artists} sizes="340px" eager />
        </button>

        <div className="rc-platter-base">
          <div
            ref={discRef}
            className="rc-vinyl-disc"
            role="slider"
            tabIndex={0}
            aria-label={`Interactive vinyl platter for ${album.title}. Drag to hold or spin, or use up and down arrow keys`}
            aria-valuemin={0}
            aria-valuemax={360}
            aria-valuenow={angleReadout}
            onPointerDown={(event) => {
              if (reduced) return;
              draggingRef.current = true;
              velRef.current = 0;
              lastPointerAngleRef.current = pointerAngle(event.clientX, event.clientY);
              lastPointerTimeRef.current = performance.now();
              onInteractChange(true);
              onPlatterHoldChange?.(true);
              event.currentTarget.setPointerCapture(event.pointerId);
            }}
            onPointerMove={(event) => {
              if (!draggingRef.current) return;
              const now = performance.now();
              const dt = Math.max(0.008, (now - lastPointerTimeRef.current) / 1000);
              const ang = pointerAngle(event.clientX, event.clientY);
              let delta = ang - lastPointerAngleRef.current;
              if (delta > 180) delta -= 360;
              if (delta < -180) delta += 360;
              angleRef.current = (angleRef.current + delta + 360) % 360;
              velRef.current = Math.max(-540, Math.min(540, delta / dt));
              lastPointerAngleRef.current = ang;
              lastPointerTimeRef.current = now;
              if (discRef.current) {
                discRef.current.style.transform = `rotate(${angleRef.current.toFixed(2)}deg)`;
              }
            }}
            onPointerUp={() => {
              if (!draggingRef.current) return;
              draggingRef.current = false;
              setAngleReadout(Math.round(angleRef.current));
              onPlatterHoldChange?.(false);
              onInteractChange(false);
            }}
            onPointerCancel={() => {
              if (!draggingRef.current) return;
              draggingRef.current = false;
              onPlatterHoldChange?.(false);
              onInteractChange(false);
            }}
            onKeyDown={(event) => {
              if (event.key === "ArrowUp" || event.key === "ArrowDown") {
                event.preventDefault();
                const delta = event.key === "ArrowUp" ? 24 : -24;
                angleRef.current = (angleRef.current + delta + 360) % 360;
                velRef.current = delta * 8;
                setAngleReadout(Math.round(angleRef.current));
                if (discRef.current) {
                  discRef.current.style.transform = `rotate(${angleRef.current.toFixed(2)}deg)`;
                }
              }
            }}
          >
            <span className="rc-vinyl-sheen" aria-hidden="true" />
            <span className="rc-vinyl-center" aria-hidden="true">
              {labelSrc && (
                <span
                  className="rc-vinyl-center-art"
                  style={{ backgroundImage: `url("${labelSrc.replace(/["\\\n]/g, encodeURIComponent)}")` }}
                />
              )}
              <span className="rc-vinyl-spindle" />
            </span>
          </div>
        </div>

        <button
          type="button"
          className="rc-tonearm"
          data-cued={tonearmCued || undefined}
          onClick={onTonearmToggle}
          aria-label="Cue tonearm"
          aria-pressed={tonearmCued}
        >
          <span className="rc-tonearm-base" aria-hidden="true">
            <span className="rc-tonearm-pivot" />
          </span>
          <span className="rc-tonearm-arm" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
