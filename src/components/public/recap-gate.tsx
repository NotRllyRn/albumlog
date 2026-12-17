"use client";

import { Volume2, VolumeX } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, type CSSProperties } from "react";

import { CoverArt } from "@/components/public/cover-art";
import { useReducedMotion } from "@/components/public/theme";
import { plural, type RecapAlbum } from "./recap-model";
import { StylusGlyph } from "./recap-stage";

type TunnelSlot = {
  x: number;
  y: number;
  z: number;
  rot: number;
  scale: number;
  opacity: number;
  wave: 1 | 2 | 3 | 4;
  delayMs: number;
};

const TUNNEL_RINGS: readonly {
  count: number;
  rx: number;
  ry: number;
  z: number;
  scale: number;
  opacity: number;
  offsetDeg: number;
  wave: 1 | 2 | 3 | 4;
  delayMs: number;
}[] = [
  // Front perimeter ring (closest to camera — rushes past immediately on warp)
  { count: 8, rx: 38, ry: 34, z: -110, scale: 0.96, opacity: 0.72, offsetDeg: 14, wave: 1, delayMs: 0 },
  // Mid tunnel ring
  { count: 8, rx: 31, ry: 28, z: -430, scale: 0.84, opacity: 0.56, offsetDeg: 36, wave: 2, delayMs: 55 },
  // Deep tunnel ring
  { count: 8, rx: 24, ry: 22, z: -780, scale: 0.74, opacity: 0.40, offsetDeg: 8, wave: 3, delayMs: 110 },
  // Far horizon wave (bursts forward out of the center as you warp in)
  { count: 8, rx: 18, ry: 17, z: -1140, scale: 0.64, opacity: 0.24, offsetDeg: 28, wave: 4, delayMs: 165 },
];

function buildTunnelSlots(): TunnelSlot[] {
  const slots: TunnelSlot[] = [];
  let idx = 0;
  for (const ring of TUNNEL_RINGS) {
    for (let i = 0; i < ring.count; i++) {
      const angle = (((i / ring.count) * 360 + ring.offsetDeg) * Math.PI) / 180;
      const jitterX = Math.sin(idx * 2.13 + ring.wave) * 2.6;
      const jitterY = Math.cos(idx * 1.87 + ring.wave) * 2.4;
      slots.push({
        x: Math.round((Math.cos(angle) * ring.rx + jitterX) * 10) / 10,
        y: Math.round((Math.sin(angle) * ring.ry + jitterY) * 10) / 10,
        z: ring.z,
        rot: (idx % 2 === 0 ? 1 : -1) * (3 + ((idx * 5) % 10)),
        scale: ring.scale,
        opacity: ring.opacity,
        wave: ring.wave,
        delayMs: ring.delayMs + (i % 4) * 12,
      });
      idx++;
    }
  }
  return slots;
}

const TUNNEL_SLOTS = buildTunnelSlots();
const WARP_FLY_MS = 560;
const WARP_MAX_DELAY_MS = Math.max(...TUNNEL_SLOTS.map((slot) => slot.delayMs));
const WARP_DURATION_MS = WARP_MAX_DELAY_MS + WARP_FLY_MS;

export function RecapGate({
  albums,
  contextLabel,
  headline,
  newCount,
  isIntro,
  hasAudio,
  muted,
  onPrimeAudio,
  onEnterComplete,
  onGoToDashboard,
}: {
  albums: RecapAlbum[];
  contextLabel: string;
  headline: string;
  newCount: number;
  isIntro: boolean;
  hasAudio: boolean;
  muted: boolean;
  onPrimeAudio: () => void;
  onEnterComplete: () => void;
  onGoToDashboard: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const enterBtnRef = useRef<HTMLButtonElement>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  const titleId = useId();
  const subId = useId();
  const [warping, setWarping] = useState(false);
  const reduced = useReducedMotion();

  const tunnelAlbums = useMemo(() => {
    if (!albums.length) return [];
    return TUNNEL_SLOTS.map((_, index) => albums[index % albums.length]);
  }, [albums]);

  useEffect(() => {
    const dialog = dialogRef.current;
    dialog?.showModal();
    enterBtnRef.current?.focus({ preventScroll: true });
    return () => dialog?.close();
  }, []);

  useEffect(() => {
    if (!warping) return;
    const timer = window.setTimeout(onEnterComplete, reduced ? 120 : WARP_DURATION_MS);
    return () => window.clearTimeout(timer);
  }, [warping, onEnterComplete, reduced]);

  function handleEnter() {
    if (warping) return;
    // Synchronously unlock & start Beat 0 audio inside the tap/click gesture (required by iOS WebKit).
    onPrimeAudio();
    setWarping(true);
    statusRef.current?.focus({ preventScroll: true });
  }

  const audioHint = hasAudio ? (muted ? "muted" : "sound on") : null;
  const subline = isIntro
    ? (audioHint ? `${audioHint === "muted" ? "Muted" : "Sound on"} · an interactive tour through the shelves` : "An interactive tour through the shelves")
    : newCount > 0
      ? (audioHint ? `${plural(newCount, "new record")} · ${audioHint}` : plural(newCount, "new record"))
      : (audioHint ? `New listening activity · ${audioHint}` : "New listening activity");

  return (
    <dialog
      ref={dialogRef}
      className="rc-room rc-gate"
      data-warping={warping || undefined}
      style={{ "--rc-warp-fly-ms": `${WARP_FLY_MS}ms` } as CSSProperties}
      aria-labelledby={titleId}
      aria-describedby={subId}
      onCancel={(event) => {
        event.preventDefault();
        if (!warping) onGoToDashboard();
      }}
    >
      <div className="rc-wash" aria-hidden="true" />
      <div className="rc-grain" aria-hidden="true" />

      {/* 3D Album Time-Warp Tunnel */}
      <div className="rc-warp-field" aria-hidden="true">
        <div className="rc-warp-bloom" />
        {tunnelAlbums.map((album, index) => {
          const slot = TUNNEL_SLOTS[index];
          return (
            <div
              key={`${album.id}-${index}`}
              className="rc-warp-sleeve"
              data-wave={slot.wave}
              style={{
                "--wx": slot.x,
                "--wy": slot.y,
                "--wz": `${slot.z}px`,
                "--wr": `${slot.rot}deg`,
                "--ws": slot.scale,
                "--wo": slot.opacity,
                "--wdelay": `${slot.delayMs}ms`,
              } as CSSProperties}
            >
              <span className="rc-float-art">
                <CoverArt album={album} artists={album.artists} sizes="180px" thumbWidth={192} eager={index < 8} />
              </span>
            </div>
          );
        })}
      </div>

      <div className="rc-gate-vignette" aria-hidden="true" />

      <p ref={statusRef} tabIndex={-1} role="status" aria-live="polite" className="sr-only">
        {warping ? "Entering listening room…" : ""}
      </p>

      <div className="rc-gate-center">
        <div className="rc-gate-brand">
          <StylusGlyph className="rc-brand-needle" />
          <span>albumlog</span>
          <span className="rc-brand-sep" aria-hidden="true">/</span>
          <span className="rc-gate-context">{contextLabel}</span>
        </div>

        <h1 id={titleId} className="rc-gate-title">{headline}</h1>
        <p id={subId} className="rc-gate-sub">
          {hasAudio && (muted ? <VolumeX size={14} aria-hidden="true" /> : <Volume2 size={14} aria-hidden="true" />)}
          <span>{subline}</span>
        </p>

        <button
          ref={enterBtnRef}
          type="button"
          className="rc-enter-btn"
          onClick={handleEnter}
          disabled={warping}
        >
          <span>Enter</span>
        </button>
      </div>

      <button
        type="button"
        className="rc-gate-skip"
        data-hidden={warping || undefined}
        disabled={warping}
        aria-hidden={warping || undefined}
        tabIndex={warping ? -1 : undefined}
        onClick={onGoToDashboard}
      >
        Go to dashboard
      </button>
    </dialog>
  );
}
