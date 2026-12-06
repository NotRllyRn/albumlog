"use client";

import Link from "next/link";
import { useEffect, useRef, type CSSProperties, type PointerEvent, type ReactNode } from "react";

import { prefersReducedMotion } from "@/components/public/theme";

export type Bubble = {
  key: string;
  href: string;
  label: string;
  weight: number;
  className?: string;
  style?: CSSProperties;
  children: ReactNode;
};

type Body = { x: number; y: number; vx: number; vy: number; r: number };
type Controller = { grab: (key: string, event: PointerEvent<HTMLElement>) => void; reshuffle: () => void };

const baseMinRadius = 22; // 44px touch target on desktop
const gap = 12; // explicit inter-node collision padding
const edgePad = 14; // strict canvas bounds padding
const dragSlop = 5;

function clamp(value: number, min: number, max: number) {
  return min >= max ? (min + max) / 2 : Math.min(Math.max(value, min), max);
}

/**
 * Draggable physics field of link bubbles. Plain DOM links (not canvas) keep every bubble focusable
 * and crawlable; a small collision + gravity simulation positions them and stops once it settles.
 */
export function BubbleField({ bubbles, label, reshuffleKey = 0 }: { bubbles: Bubble[]; label: string; reshuffleKey?: number }) {
  const stage = useRef<HTMLDivElement>(null);
  const elements = useRef(new Map<string, HTMLElement>());
  const bodies = useRef(new Map<string, Body>());
  const controller = useRef<Controller | null>(null);
  const suppressClick = useRef(false);
  const keys = bubbles.map(({ key }) => key).join("\n");

  useEffect(() => {
    if (reshuffleKey > 0) controller.current?.reshuffle();
  }, [reshuffleKey]);

  useEffect(() => {
    const root = stage.current;
    if (!root) return;
    const state = bodies.current;
    const items = bubbles;
    const live = new Set(items.map(({ key }) => key));
    for (const key of state.keys()) if (!live.has(key)) state.delete(key);

    let width = 0;
    let height = 0;
    let alpha = 1;
    let frame = 0;
    let drag: { key: string; dx: number; dy: number } | null = null;
    const reduced = prefersReducedMotion();
    const maxWeight = Math.max(1, ...items.map(({ weight }) => weight));
    const base = items.map(({ weight }) => 0.34 + 0.66 * Math.sqrt(weight / maxWeight));

    function clampBody(body: Body) {
      const minX = body.r + edgePad;
      const maxX = width - body.r - edgePad;
      const minY = body.r + edgePad;
      const maxY = height - body.r - edgePad;
      const x = clamp(body.x, minX, maxX);
      const y = clamp(body.y, minY, maxY);
      if (x !== body.x) { body.x = x; body.vx = 0; }
      if (y !== body.y) { body.y = y; body.vy = 0; }
    }

    function sizeRadii() {
      const innerW = Math.max(80, width - edgePad * 2);
      const innerH = Math.max(80, height - edgePad * 2);
      const isNarrow = width < 640;
      const minR = isNarrow ? Math.max(18, Math.min(baseMinRadius, innerW * 0.065)) : baseMinRadius;
      const maxR = isNarrow
        ? Math.min(innerW * 0.21, innerH * 0.19, 68)
        : Math.min(innerW * 0.17, innerH * 0.23, 94);
      const area = base.reduce((sum, value) => sum + Math.PI * value * value, 0) || 1;
      let scale = Math.min(maxR, Math.sqrt((innerW * innerH * (isNarrow ? 0.38 : 0.44)) / area));

      // Shrink scale iteratively so circles + explicit inter-node gap fit cleanly inside the padded bounds.
      const budget = innerW * innerH * 0.56;
      let effectiveMinR = minR;
      for (let attempt = 0; attempt < 10; attempt++) {
        const used = base.reduce((sum, value) => {
          const r = clamp(value * scale, effectiveMinR, maxR);
          const padded = r + gap / 2;
          return sum + Math.PI * padded * padded;
        }, 0);
        if (used <= budget) break;
        const shrink = Math.sqrt(budget / used) * 0.96;
        scale *= shrink;
        if (scale * 0.34 < effectiveMinR) effectiveMinR = Math.max(15, effectiveMinR * shrink);
      }

      items.forEach(({ key }, index) => {
        const r = clamp(base[index] * scale, effectiveMinR, maxR);
        const ring = Math.sqrt(index + 0.5) * (scale * 0.65 + gap * 0.5);
        const angle = index * 2.399963;
        const body = state.get(key) ?? {
          x: width / 2 + Math.cos(angle) * ring * (isNarrow ? 1.05 : 1.35),
          y: height / 2 + Math.sin(angle) * ring * 0.82,
          vx: 0,
          vy: 0,
          r,
        };
        body.r = r;
        clampBody(body);
        state.set(key, body);
      });
    }

    function resolveCollisions(list: readonly (readonly [string, Body])[]) {
      let moved = 0;
      for (let pass = 0; pass < 3; pass++) {
        for (let i = 0; i < list.length; i++) {
          const [keyA, a] = list[i];
          for (let j = i + 1; j < list.length; j++) {
            const [keyB, b] = list[j];
            let dx = b.x - a.x;
            let dy = b.y - a.y;
            const reach = a.r + b.r + gap;
            if (Math.abs(dx) >= reach || Math.abs(dy) >= reach) continue;
            let distance = Math.hypot(dx, dy);
            if (distance >= reach) continue;
            if (distance < 0.01) {
              const angle = ((i * 31 + j * 17) % 360) * (Math.PI / 180);
              dx = Math.cos(angle);
              dy = Math.sin(angle);
              distance = 1;
            }
            const overlap = reach - distance;
            const nx = dx / distance;
            const ny = dy / distance;
            // Heavier (larger) bubbles yield less; the dragged one doesn't yield at all.
            const aFixed = drag?.key === keyA;
            const bFixed = drag?.key === keyB;
            const share = aFixed ? 0 : bFixed ? 1 : (b.r * b.r) / (a.r * a.r + b.r * b.r);
            a.x -= nx * overlap * share;
            a.y -= ny * overlap * share;
            b.x += nx * overlap * (1 - share);
            b.y += ny * overlap * (1 - share);
            moved += overlap;
          }
        }
        for (const [key, body] of list) {
          if (drag?.key === key) continue;
          clampBody(body);
        }
      }
      return moved;
    }

    function tick() {
      const list = items.map(({ key }) => [key, state.get(key)!] as const);
      const cx = width / 2;
      const cy = height / 2;
      let moved = 0;
      for (const [key, body] of list) {
        if (drag?.key === key) { body.vx = body.vy = 0; continue; }
        body.vx += (cx - body.x) * 0.0038 * alpha;
        body.vy += (cy - body.y) * 0.0075 * alpha;
        body.vx *= 0.8;
        body.vy *= 0.8;
        body.x += body.vx;
        body.y += body.vy;
        clampBody(body);
        moved += Math.abs(body.vx) + Math.abs(body.vy);
      }
      moved += resolveCollisions(list);
      alpha *= 0.985;
      return moved / Math.max(1, list.length);
    }

    function paint() {
      for (const { key } of items) {
        const body = state.get(key);
        const element = elements.current.get(key);
        if (!body || !element) continue;
        element.style.width = element.style.height = `${body.r * 2}px`;
        element.style.transform = `translate3d(${body.x - body.r}px, ${body.y - body.r}px, 0)`;
        element.style.setProperty("--r", `${body.r}px`);
        element.toggleAttribute("data-large", body.r >= 38);
      }
    }

    function loop() {
      frame = 0;
      let motion = tick();
      // Reduced motion: solve to rest inside one frame, so bubbles jump instead of drifting.
      for (let step = 0; reduced && !drag && motion > 0.02 && step < 400; step++) motion = tick();
      paint();
      if (drag || motion > 0.02) frame = requestAnimationFrame(loop);
    }

    function wake(heat = 0.6) {
      alpha = Math.max(alpha, heat);
      if (!frame) frame = requestAnimationFrame(loop);
    }

    function measure() {
      const rect = root!.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      width = rect.width;
      height = rect.height;
      sizeRadii();
      alpha = 1;
      // Settle initial positions off-screen so first paint has zero overlap or edge clipping.
      for (let step = 0; step < (reduced ? 240 : 80); step++) {
        if (tick() <= 0.02) break;
      }
      paint();
      if (!reduced) wake(0.35);
      root!.dataset.ready = "";
    }

    function pointFor(event: { clientX: number; clientY: number }) {
      const rect = root!.getBoundingClientRect();
      return { x: event.clientX - rect.left, y: event.clientY - rect.top };
    }

    let releasePointer: (() => void) | undefined;
    controller.current = {
      reshuffle() {
        if (!width || !height) return;
        const innerW = Math.max(40, width - edgePad * 2);
        const innerH = Math.max(40, height - edgePad * 2);
        const phase = Math.random() * Math.PI * 2;
        items.forEach(({ key }, index) => {
          const body = state.get(key);
          if (!body) return;
          const angle = phase + index * 2.399963 + (Math.random() - 0.5) * 0.6;
          const spread = 0.15 + Math.random() * 0.36;
          body.x = width / 2 + Math.cos(angle) * innerW * spread;
          body.y = height / 2 + Math.sin(angle) * innerH * spread;
          body.vx = (Math.random() - 0.5) * 8;
          body.vy = (Math.random() - 0.5) * 8;
          clampBody(body);
        });
        if (reduced) {
          alpha = 1;
          for (let step = 0; step < 260; step++) {
            if (tick() <= 0.02) break;
          }
          paint();
        } else {
          wake(1);
        }
      },
      grab(key, event) {
        const body = state.get(key);
        if (!body || event.button !== 0 || releasePointer) return;
        const target = event.currentTarget;
        const start = pointFor(event);
        let dragging = false;
        suppressClick.current = false;
        target.setPointerCapture(event.pointerId);
        const onMove = (move: globalThis.PointerEvent) => {
          if (move.pointerId !== event.pointerId) return;
          const point = pointFor(move);
          if (!dragging) {
            if (Math.hypot(point.x - start.x, point.y - start.y) < dragSlop) return;
            dragging = true;
            suppressClick.current = true;
            drag = { key, dx: body.x - start.x, dy: body.y - start.y };
            target.dataset.dragging = "";
          }
          body.x = clamp(point.x + drag!.dx, body.r + edgePad, width - body.r - edgePad);
          body.y = clamp(point.y + drag!.dy, body.r + edgePad, height - body.r - edgePad);
          wake(0.35);
        };
        const onUp = (up: globalThis.PointerEvent) => {
          if (up.pointerId !== event.pointerId) return;
          releasePointer?.();
          wake(0.2);
        };
        releasePointer = () => {
          target.removeEventListener("pointermove", onMove);
          target.removeEventListener("pointerup", onUp);
          target.removeEventListener("pointercancel", onUp);
          target.removeEventListener("lostpointercapture", onUp);
          if (target.hasPointerCapture(event.pointerId)) target.releasePointerCapture(event.pointerId);
          delete target.dataset.dragging;
          drag = null;
          releasePointer = undefined;
        };
        target.addEventListener("pointermove", onMove);
        target.addEventListener("pointerup", onUp);
        target.addEventListener("pointercancel", onUp);
        target.addEventListener("lostpointercapture", onUp);
      },
    };

    const observer = new ResizeObserver(measure);
    observer.observe(root);
    measure();
    return () => {
      releasePointer?.();
      observer.disconnect();
      cancelAnimationFrame(frame);
      controller.current = null;
    };
    // `keys` captures identity changes; bubble content updates don't need a new simulation.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keys]);

  return (
    <div ref={stage} className="bubble-field" role="list" aria-label={label}>
      {bubbles.map((bubble) => (
        <div key={bubble.key} role="listitem" className="bubble-item">
          <Link
            ref={(element) => {
              if (element) elements.current.set(bubble.key, element);
              else elements.current.delete(bubble.key);
            }}
            href={bubble.href} aria-label={bubble.label} draggable={false}
            className={`bubble ${bubble.className ?? ""}`} style={bubble.style}
            onPointerDown={(event) => controller.current?.grab(bubble.key, event)}
            onClick={(event) => {
              if (!suppressClick.current) return;
              suppressClick.current = false;
              event.preventDefault();
            }}
          >
            {bubble.children}
          </Link>
        </div>
      ))}
    </div>
  );
}
