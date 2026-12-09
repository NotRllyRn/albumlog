"use client";

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";

import { artistLine, CoverArt } from "@/components/public/cover-art";
import type { RecapAlbum } from "./recap-model";

type Anchor = { rx: number; ry: number; rot: number; scale: number };

const DESKTOP_ANCHORS: readonly Anchor[] = [
  { rx: 0.09, ry: 0.19, rot: -11, scale: 1.02 },
  { rx: 0.24, ry: 0.11, rot: -5, scale: 0.86 },
  { rx: 0.76, ry: 0.11, rot: 6, scale: 0.86 },
  { rx: 0.91, ry: 0.19, rot: 10, scale: 1.02 },
  { rx: 0.08, ry: 0.50, rot: 7, scale: 0.94 },
  { rx: 0.92, ry: 0.51, rot: -7, scale: 0.94 },
  { rx: 0.10, ry: 0.80, rot: 9, scale: 0.98 },
  { rx: 0.25, ry: 0.88, rot: -6, scale: 0.86 },
  { rx: 0.75, ry: 0.88, rot: 6, scale: 0.86 },
  { rx: 0.90, ry: 0.80, rot: -10, scale: 0.98 },
];

// Organically staggered mobile perimeter anchors (no rigid two-row grid).
const MOBILE_ANCHORS: readonly Anchor[] = [
  { rx: 0.12, ry: 0.08, rot: -11, scale: 0.92 },
  { rx: 0.55, ry: 0.04, rot: 4, scale: 0.86 },
  { rx: 0.89, ry: 0.13, rot: 10, scale: 0.94 },
  { rx: 0.11, ry: 0.84, rot: 9, scale: 0.94 },
  { rx: 0.46, ry: 0.94, rot: -4, scale: 0.86 },
  { rx: 0.88, ry: 0.88, rot: -9, scale: 0.92 },
];

type SleeveBody = {
  x: number;
  y: number;
  vx: number;
  vy: number;
  rot: number;
  vrot: number;
  scale: number;
  phase: number;
};

type SafeBox = { left: number; top: number; right: number; bottom: number; cx: number; cy: number };

function clampCoord(value: number, min: number, max: number) {
  if (max <= min) return min;
  return Math.max(min, Math.min(max, value));
}

function measureSafeBox(
  layer: HTMLDivElement,
  safeEl: HTMLElement | null | undefined,
  isNarrow: boolean,
): SafeBox {
  const layerRect = layer.getBoundingClientRect();
  const w = layer.clientWidth || layerRect.width || window.innerWidth;
  const h = layer.clientHeight || layerRect.height || 560;
  const marginX = isNarrow ? 12 : 24;
  const marginY = isNarrow ? 14 : 24;

  if (safeEl && layerRect.width > 0 && layerRect.height > 0) {
    const r = safeEl.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) {
      const left = r.left - layerRect.left - marginX;
      const top = r.top - layerRect.top - marginY;
      const right = r.right - layerRect.left + marginX;
      const bottom = r.bottom - layerRect.top + marginY;
      return { left, top, right, bottom, cx: (left + right) / 2, cy: (top + bottom) / 2 };
    }
  }

  const halfW = isNarrow ? w * 0.44 : Math.min(370, w * 0.30);
  const halfH = isNarrow ? h * 0.31 : Math.min(235, h * 0.36);
  const cx = w / 2;
  const cy = h / 2;
  return { left: cx - halfW, top: cy - halfH, right: cx + halfW, bottom: cy + halfH, cx, cy };
}

/**
 * Push a sleeve cleanly outside the central copy safe-zone rectangle (eyebrow through gesture hint).
 * Prefers axes that fit inside the viewport so sleeves never pin against an edge on top of text.
 */
function ejectFromSafeBox(
  b: SleeveBody,
  sw: number,
  sh: number,
  safe: SafeBox,
  padX: number,
  padY: number,
  w: number,
  h: number,
  applyBounce: boolean,
) {
  const maxX = Math.max(padX, w - sw - padX);
  const maxY = Math.max(padY, h - sh - padY);
  // Expand effective footprint slightly for slight sleeve tilt.
  const padRot = 6;
  const sLeft = b.x - padRot;
  const sRight = b.x + sw + padRot;
  const sTop = b.y - padRot;
  const sBottom = b.y + sh + padRot;

  const overlapX = Math.min(sRight, safe.right) - Math.max(sLeft, safe.left);
  const overlapY = Math.min(sBottom, safe.bottom) - Math.max(sTop, safe.top);
  if (overlapX <= 0 || overlapY <= 0) return;

  const targetLeft = safe.left - sw - padRot;
  const targetRight = safe.right + padRot;
  const targetTop = safe.top - sh - padRot;
  const targetBottom = safe.bottom + padRot;

  const candidates: { axis: "x" | "y"; pos: number; dist: number; dir: number }[] = [];
  if (targetLeft >= padX) candidates.push({ axis: "x", pos: targetLeft, dist: Math.abs(b.x - targetLeft), dir: -1 });
  if (targetRight <= maxX) candidates.push({ axis: "x", pos: targetRight, dist: Math.abs(b.x - targetRight), dir: 1 });
  if (targetTop >= padY) candidates.push({ axis: "y", pos: targetTop, dist: Math.abs(b.y - targetTop), dir: -1 });
  if (targetBottom <= maxY) candidates.push({ axis: "y", pos: targetBottom, dist: Math.abs(b.y - targetBottom), dir: 1 });

  if (candidates.length > 0) {
    candidates.sort((a, c) => a.dist - c.dist);
    const pick = candidates[0];
    if (pick.axis === "x") {
      b.x = clampCoord(pick.pos, padX, maxX);
      if (applyBounce) b.vx = pick.dir * Math.max(Math.abs(b.vx) * 0.65, 0.35);
    } else {
      b.y = clampCoord(pick.pos, padY, maxY);
      if (applyBounce) b.vy = pick.dir * Math.max(Math.abs(b.vy) * 0.65, 0.35);
    }
    return;
  }

  // Tight viewport fallback: push toward nearest clear corner horizontally.
  const cx = b.x + sw / 2;
  const pushRight = cx >= safe.cx;
  b.x = pushRight ? maxX : padX;
  if (applyBounce) b.vx = (pushRight ? 1 : -1) * Math.max(Math.abs(b.vx) * 0.5, 0.25);
}

/**
 * Chapter 1 kinetic 2D physics sandbox: real archive album sleeves orbit, repel from pointer,
 * respect the measured central stat clearing (eyebrow to gesture hint), stay clamped inside the
 * viewport, and can be grabbed, spun, flung, auditioned, or inspected even while muted/blocked.
 */
export function FlyingSleevesField({
  albums,
  paused,
  reduced,
  activeAudioSlug,
  scatterNonce,
  safeZoneRef,
  auditionAlbum,
  openInCrate,
  onInteractChange,
}: {
  albums: RecapAlbum[];
  paused: boolean;
  reduced: boolean;
  activeAudioSlug: string | null;
  scatterNonce: number;
  safeZoneRef?: RefObject<HTMLDivElement | null>;
  auditionAlbum: (album: RecapAlbum) => void;
  openInCrate: (album: RecapAlbum) => void;
  onInteractChange: (interacting: boolean) => void;
}) {
  const layerRef = useRef<HTMLDivElement>(null);
  const sleeveRefs = useRef<(HTMLDivElement | null)[]>([]);
  const bodiesRef = useRef<SleeveBody[]>([]);
  const safeBoxRef = useRef<SafeBox | null>(null);
  const pointerRef = useRef({ x: -9999, y: -9999 });
  const dragRef = useRef<{
    idx: number;
    offsetX: number;
    offsetY: number;
    lastX: number;
    lastY: number;
    startX: number;
    startY: number;
    moved: boolean;
  } | null>(null);
  const [draggingIdx, setDraggingIdx] = useState<number | null>(null);
  const [selectedSlug, setSelectedSlug] = useState<string | null>(null);
  const [compact, setCompact] = useState(false);

  const visibleAlbums = albums.slice(0, compact ? MOBILE_ANCHORS.length : DESKTOP_ANCHORS.length);

  const activateSleeve = useCallback((album: RecapAlbum) => {
    const alreadySelected = selectedSlug === album.slug || activeAudioSlug === album.slug;
    if (album.previewUrl && !alreadySelected) {
      setSelectedSlug(album.slug);
      auditionAlbum(album);
      return;
    }
    openInCrate(album);
  }, [selectedSlug, activeAudioSlug, auditionAlbum, openInCrate]);

  const layoutBodies = useCallback(() => {
    const layer = layerRef.current;
    if (!layer) return;
    const w = layer.clientWidth || window.innerWidth;
    const h = layer.clientHeight || 560;
    const isNarrow = w < 640;
    setCompact((prev) => (prev === isNarrow ? prev : isNarrow));
    const safeBox = measureSafeBox(layer, safeZoneRef?.current, isNarrow);
    safeBoxRef.current = safeBox;

    const anchors = isNarrow ? MOBILE_ANCHORS : DESKTOP_ANCHORS;
    const count = Math.min(albums.length, anchors.length);
    const padX = isNarrow ? 10 : 16;
    const padY = isNarrow ? 10 : 16;
    const next: SleeveBody[] = [];

    for (let i = 0; i < count; i++) {
      const a = anchors[i];
      const el = sleeveRefs.current[i];
      const sw = el?.offsetWidth || (isNarrow ? 78 : 144);
      const sh = el?.offsetHeight || (isNarrow ? 78 : 168);
      const x = clampCoord(w * a.rx - sw / 2, padX, w - sw - padX);
      const y = clampCoord(h * a.ry - sh / 2, padY, h - sh - padY);
      const body: SleeveBody = {
        x,
        y,
        vx: Math.cos(i * 1.7) * 0.42,
        vy: Math.sin(i * 1.3) * 0.42,
        rot: a.rot,
        vrot: (i % 2 === 0 ? 1 : -1) * 0.055,
        scale: a.scale,
        phase: i * 1.07,
      };
      ejectFromSafeBox(body, sw, sh, safeBox, padX, padY, w, h, false);
      next.push(body);
      if (el) {
        el.style.transform = `translate3d(${body.x.toFixed(1)}px, ${body.y.toFixed(1)}px, 0) rotate(${a.rot.toFixed(1)}deg) scale(${a.scale})`;
      }
    }
    bodiesRef.current = next;
  }, [albums.length, safeZoneRef]);

  useEffect(() => {
    layoutBodies();
    const layer = layerRef.current;
    const safeEl = safeZoneRef?.current;
    if (!layer || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => layoutBodies());
    observer.observe(layer);
    if (safeEl) observer.observe(safeEl);
    return () => observer.disconnect();
  }, [layoutBodies, safeZoneRef]);

  useEffect(() => {
    if (scatterNonce <= 0 || reduced) return;
    const layer = layerRef.current;
    if (!layer) return;
    const midX = layer.clientWidth / 2;
    const midY = layer.clientHeight / 2;
    for (let i = 0; i < bodiesRef.current.length; i++) {
      const b = bodiesRef.current[i];
      const angle = Math.atan2(b.y - midY, b.x - midX) + (i % 2 === 0 ? 0.55 : -0.55);
      const speed = 6.5 + (i % 4) * 1.9;
      b.vx = Math.cos(angle) * speed;
      b.vy = Math.sin(angle) * speed;
      b.vrot = (i % 2 === 0 ? 1 : -1) * (2.4 + (i % 3));
    }
  }, [scatterNonce, reduced]);

  useEffect(() => {
    if (reduced) return;
    let raf = 0;
    let t = 0;

    const tick = () => {
      t += 0.016;
      const layer = layerRef.current;
      if (layer && !paused) {
        const w = layer.clientWidth || window.innerWidth;
        const h = layer.clientHeight || 560;
        const isNarrow = w < 640;
        const bodies = bodiesRef.current;
        const drag = dragRef.current;
        const ptr = pointerRef.current;
        const safeBox = measureSafeBox(layer, safeZoneRef?.current, isNarrow);
        safeBoxRef.current = safeBox;

        const padX = isNarrow ? 10 : 16;
        const padY = isNarrow ? 10 : 16;
        const halo = isNarrow ? 14 : 24;

        for (let i = 0; i < bodies.length; i++) {
          const b = bodies[i];
          const el = sleeveRefs.current[i];
          if (!el) continue;
          const sw = el.offsetWidth || (isNarrow ? 78 : 144);
          const sh = el.offsetHeight || (isNarrow ? 78 : 168);

          if (!drag || drag.idx !== i) {
            // Gentle orbital drift
            b.vx += Math.cos(t * 0.65 + b.phase) * 0.016;
            b.vy += Math.sin(t * 0.58 + b.phase) * 0.016;

            const cx = b.x + sw / 2;
            const cy = b.y + sh / 2;

            // Pointer repulsion field
            const dx = cx - ptr.x;
            const dy = cy - ptr.y;
            const dist = Math.hypot(dx, dy);
            if (dist < 165 && dist > 1) {
              const force = ((165 - dist) / 165) * 0.54;
              b.vx += (dx / dist) * force;
              b.vy += (dy / dist) * force;
              b.vrot += (dx / dist) * 0.13;
            }

            // Soft halo repulsion around measured central copy block (eyebrow through gesture hint)
            const closestX = clampCoord(cx, safeBox.left, safeBox.right);
            const closestY = clampCoord(cy, safeBox.top, safeBox.bottom);
            const sdx = cx - closestX;
            const sdy = cy - closestY;
            const sDist = Math.hypot(sdx, sdy);
            const clearRadius = Math.max(sw, sh) * 0.55 + halo;
            if (sDist > 0.5 && sDist < clearRadius) {
              const push = ((clearRadius - sDist) / clearRadius) * 0.34;
              b.vx += (sdx / sDist) * push;
              b.vy += (sdy / sDist) * push;
            }

            b.x += b.vx;
            b.y += b.vy;
            b.rot += b.vrot;
            b.vx *= 0.985;
            b.vy *= 0.985;
            b.vrot *= 0.968;

            // Hard projection outside measured safe zone so captions/sleeves never cover eyebrow or hint
            ejectFromSafeBox(b, sw, sh, safeBox, padX, padY, w, h, true);

            // Strict stage boundary clamping so sleeves never clip off viewport edges
            const maxX = Math.max(padX, w - sw - padX);
            const maxY = Math.max(padY, h - sh - padY);
            if (b.x < padX) { b.x = padX; b.vx = Math.abs(b.vx) * 0.76 + 0.15; }
            if (b.x > maxX) { b.x = maxX; b.vx = -Math.abs(b.vx) * 0.76 - 0.15; }
            if (b.y < padY) { b.y = padY; b.vy = Math.abs(b.vy) * 0.76 + 0.15; }
            if (b.y > maxY) { b.y = maxY; b.vy = -Math.abs(b.vy) * 0.76 - 0.15; }
          }

          el.style.transform = `translate3d(${b.x.toFixed(1)}px, ${b.y.toFixed(1)}px, 0) rotate(${b.rot.toFixed(1)}deg) scale(${b.scale})`;
        }
      }
      raf = requestAnimationFrame(tick);
    };

    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [paused, reduced, safeZoneRef]);

  if (visibleAlbums.length === 0) return null;

  return (
    <div
      ref={layerRef}
      className="rc-physics-layer"
      onPointerMove={(event) => {
        const rect = event.currentTarget.getBoundingClientRect();
        const px = event.clientX - rect.left;
        const py = event.clientY - rect.top;
        pointerRef.current = { x: px, y: py };

        const drag = dragRef.current;
        if (drag && bodiesRef.current[drag.idx]) {
          const body = bodiesRef.current[drag.idx];
          const el = sleeveRefs.current[drag.idx];
          const sw = el?.offsetWidth || 120;
          const sh = el?.offsetHeight || 120;
          const nx = clampCoord(px - drag.offsetX, 8, rect.width - sw - 8);
          const ny = clampCoord(py - drag.offsetY, 8, rect.height - sh - 8);
          if (!drag.moved && Math.hypot(px - drag.startX, py - drag.startY) > 6) drag.moved = true;
          body.vx = (nx - drag.lastX) * 0.75;
          body.vy = (ny - drag.lastY) * 0.75;
          body.vrot = body.vx * 0.24;
          body.x = nx;
          body.y = ny;
          drag.lastX = nx;
          drag.lastY = ny;
          if (el) {
            el.style.transform = `translate3d(${body.x.toFixed(1)}px, ${body.y.toFixed(1)}px, 0) rotate(${body.rot.toFixed(1)}deg) scale(${(body.scale * 1.05).toFixed(2)})`;
          }
        }
      }}
      onPointerLeave={() => {
        pointerRef.current = { x: -9999, y: -9999 };
      }}
    >
      {visibleAlbums.map((album, idx) => {
        const active = activeAudioSlug === album.slug;
        const selected = selectedSlug === album.slug;
        return (
          <div
            key={album.id}
            ref={(node) => { sleeveRefs.current[idx] = node; }}
            className="rc-flying-sleeve"
            data-dragging={draggingIdx === idx || undefined}
            data-playing={active || undefined}
            data-selected={selected || undefined}
            role="button"
            tabIndex={0}
            aria-label={`${album.title} by ${artistLine(album.artists)}${album.previewUrl ? (selected || active ? ". Select again to inspect notes, or drag to fling" : ". Select to audition preview, select again for notes, or drag to fling") : ". Select to inspect notes, or drag to fling"}`}
            onPointerDown={(event) => {
              if (reduced) return;
              const layer = layerRef.current;
              const body = bodiesRef.current[idx];
              if (!layer || !body) return;
              const rect = layer.getBoundingClientRect();
              const px = event.clientX - rect.left;
              const py = event.clientY - rect.top;
              dragRef.current = {
                idx,
                offsetX: px - body.x,
                offsetY: py - body.y,
                lastX: body.x,
                lastY: body.y,
                startX: px,
                startY: py,
                moved: false,
              };
              setDraggingIdx(idx);
              onInteractChange(true);
              event.currentTarget.setPointerCapture(event.pointerId);
            }}
            onPointerUp={() => {
              const drag = dragRef.current;
              const wasClick = drag && drag.idx === idx && !drag.moved;
              dragRef.current = null;
              setDraggingIdx(null);
              onInteractChange(false);
              if (wasClick) activateSleeve(album);
            }}
            onPointerCancel={() => {
              dragRef.current = null;
              setDraggingIdx(null);
              onInteractChange(false);
            }}
            onClick={() => {
              if (reduced) activateSleeve(album);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                activateSleeve(album);
              }
            }}
          >
            <span className="rc-flying-frame">
              <CoverArt album={album} artists={album.artists} sizes="168px" eager={idx < 6} />
              {active && (
                <span className="rc-flying-eq" aria-hidden="true">
                  <i /><i /><i />
                </span>
              )}
            </span>
            <span className="rc-flying-cap">{album.title}</span>
          </div>
        );
      })}
    </div>
  );
}

/**
 * Chapter 4 live multi-harmonic acoustic wave tether connecting two sonically linked records.
 * Hovering excites the string; clicking plucks it; selecting a genre tag tunes its harmonic frequency.
 * Under prefers-reduced-motion, renders one crisp static wave with zero rAF loops.
 */
export function AcousticBridgeCanvas({
  freq,
  pluckNonce,
  paused,
  reduced,
  label,
}: {
  freq: number;
  pluckNonce: number;
  paused: boolean;
  reduced: boolean;
  label: string;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const stateRef = useRef({ amp: 14, freq, phase: 0 });

  useEffect(() => {
    stateRef.current.freq = freq;
  }, [freq]);

  useEffect(() => {
    if (pluckNonce > 0 && !reduced) {
      stateRef.current.amp = Math.min(50, stateRef.current.amp + 28);
    }
  }, [pluckNonce, reduced]);

  useEffect(() => {
    const wrap = wrapRef.current;
    const canvas = canvasRef.current;
    if (!wrap || !canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let width = 10;
    let height = 10;
    let raf = 0;

    const draw = () => {
      if (width <= 10 || height <= 10) return;
      const st = stateRef.current;
      if (!paused && !reduced) {
        st.phase += 0.055 * st.freq;
        st.amp += (12 - st.amp) * 0.04;
      }

      ctx.clearRect(0, 0, width, height);
      const grad = ctx.createLinearGradient(0, 0, width, 0);
      grad.addColorStop(0, "#7a5a32");
      grad.addColorStop(0.5, "#d99b4a");
      grad.addColorStop(1, "#ef735a");

      const amp = reduced ? 12 : st.amp;
      for (let line = 0; line < 3; line++) {
        ctx.beginPath();
        ctx.strokeStyle = grad;
        ctx.lineWidth = line === 1 ? 2.4 : 1.1;
        ctx.globalAlpha = line === 1 ? 0.95 : 0.36;
        for (let x = 0; x <= width; x += 4) {
          const norm = x / width;
          const env = Math.sin(norm * Math.PI);
          const y = height / 2 + Math.sin(norm * Math.PI * 3.5 * st.freq + st.phase + line * 0.9) * amp * env;
          if (x === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    };

    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const rect = wrap.getBoundingClientRect();
      width = Math.max(10, rect.width);
      height = Math.max(10, rect.height);
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      draw();
    };

    resize();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(resize) : null;
    observer?.observe(wrap);

    if (!reduced) {
      const loop = () => {
        draw();
        raf = requestAnimationFrame(loop);
      };
      raf = requestAnimationFrame(loop);
    }

    return () => {
      observer?.disconnect();
      if (raf) cancelAnimationFrame(raf);
    };
  }, [paused, reduced, freq]);

  const pluck = () => {
    if (!reduced) stateRef.current.amp = Math.min(52, stateRef.current.amp + 30);
  };

  return (
    <div
      ref={wrapRef}
      className="rc-bridge-canvas-wrap"
      role="button"
      tabIndex={0}
      aria-label={`Pluck acoustic wave. ${label}`}
      onPointerMove={() => {
        if (!reduced) stateRef.current.amp = Math.min(40, stateRef.current.amp + 2.2);
      }}
      onClick={pluck}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          pluck();
        }
      }}
    >
      <canvas ref={canvasRef} aria-hidden="true" />
    </div>
  );
}
