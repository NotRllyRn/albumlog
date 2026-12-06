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
type Controller = { grab: (key: string, event: PointerEvent<HTMLElement>) => void };

const minRadius = 22; // 44px touch target
const gap = 6;
const dragSlop = 5;

/**
 * Draggable physics field of link bubbles. Plain DOM links (not canvas) keep every bubble focusable
 * and crawlable; a small collision + gravity simulation positions them and stops once it settles.
 */
export function BubbleField({ bubbles, label }: { bubbles: Bubble[]; label: string }) {
  const stage = useRef<HTMLDivElement>(null);
  const elements = useRef(new Map<string, HTMLElement>());
  const bodies = useRef(new Map<string, Body>());
  const controller = useRef<Controller | null>(null);
  const suppressClick = useRef(false);
  const keys = bubbles.map(({ key }) => key).join("\n");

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
    const base = items.map(({ weight }) => 0.32 + 0.68 * Math.sqrt(weight / maxWeight));

    function sizeRadii() {
      const area = base.reduce((sum, value) => sum + Math.PI * value * value, 0) || 1;
      const scale = Math.min(Math.min(width, height) * 0.24, Math.sqrt((width * height * 0.44) / area));
      items.forEach(({ key }, index) => {
        const ring = Math.sqrt(index + 0.5) * scale * 0.62;
        const angle = index * 2.399963;
        const body = state.get(key) ?? {
          x: width / 2 + Math.cos(angle) * ring * 1.35, y: height / 2 + Math.sin(angle) * ring * 0.8, vx: 0, vy: 0, r: 0,
        };
        body.r = Math.max(minRadius, base[index] * scale);
        state.set(key, body);
      });
    }

    function tick() {
      const list = items.map(({ key }) => [key, state.get(key)!] as const);
      const cx = width / 2;
      const cy = height / 2;
      for (const [key, body] of list) {
        if (drag?.key === key) continue;
        body.vx += (cx - body.x) * 0.004 * alpha;
        body.vy += (cy - body.y) * 0.009 * alpha;
      }
      let moved = 0;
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
          if (distance < 0.01) { dx = Math.random() - 0.5; dy = Math.random() - 0.5; distance = Math.hypot(dx, dy); }
          const push = ((reach - distance) / distance) * 0.5;
          // Heavier (larger) bubbles yield less; the dragged one doesn't yield at all.
          const aFixed = drag?.key === keyA;
          const bFixed = drag?.key === keyB;
          const share = aFixed ? 0 : bFixed ? 1 : (b.r * b.r) / (a.r * a.r + b.r * b.r);
          a.x -= dx * push * share;
          a.y -= dy * push * share;
          b.x += dx * push * (1 - share);
          b.y += dy * push * (1 - share);
          moved += push * distance;
        }
      }
      for (const [key, body] of list) {
        if (drag?.key === key) { body.vx = body.vy = 0; continue; }
        body.vx *= 0.82;
        body.vy *= 0.82;
        body.x += body.vx;
        body.y += body.vy;
        const x = Math.min(Math.max(body.x, body.r), width - body.r);
        const y = Math.min(Math.max(body.y, body.r), height - body.r);
        if (x !== body.x) { body.x = x; body.vx = 0; }
        if (y !== body.y) { body.y = y; body.vy = 0; }
        moved += Math.abs(body.vx) + Math.abs(body.vy);
      }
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
        element.toggleAttribute("data-large", body.r >= 40);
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
      wake(1);
      root!.dataset.ready = "";
    }

    function pointFor(event: { clientX: number; clientY: number }) {
      const rect = root!.getBoundingClientRect();
      return { x: event.clientX - rect.left, y: event.clientY - rect.top };
    }

    controller.current = {
      grab(key, event) {
        const body = state.get(key);
        if (!body || event.button !== 0) return;
        const target = event.currentTarget;
        const start = pointFor(event);
        let dragging = false;
        suppressClick.current = false;
        target.setPointerCapture(event.pointerId);
        const onMove = (move: globalThis.PointerEvent) => {
          const point = pointFor(move);
          if (!dragging) {
            if (Math.hypot(point.x - start.x, point.y - start.y) < dragSlop) return;
            dragging = true;
            suppressClick.current = true;
            drag = { key, dx: body.x - start.x, dy: body.y - start.y };
            target.dataset.dragging = "";
          }
          body.x = Math.min(Math.max(point.x + drag!.dx, body.r), width - body.r);
          body.y = Math.min(Math.max(point.y + drag!.dy, body.r), height - body.r);
          wake(0.35);
        };
        const onUp = () => {
          target.removeEventListener("pointermove", onMove);
          target.removeEventListener("pointerup", onUp);
          target.removeEventListener("pointercancel", onUp);
          delete target.dataset.dragging;
          drag = null;
          wake(0.2);
        };
        target.addEventListener("pointermove", onMove);
        target.addEventListener("pointerup", onUp);
        target.addEventListener("pointercancel", onUp);
      },
    };

    const observer = new ResizeObserver(measure);
    observer.observe(root);
    measure();
    return () => {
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
