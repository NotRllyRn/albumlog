"use client";

import { useLayoutEffect, useRef, useState } from "react";

export type Bar = { key: string; label: string; tick?: string; value: number; detail: string };

type MonthRow = { month: string; albums: number; listens: number };

/**
 * Consecutive calendar months (UTC, `YYYY-MM`) from `start` through `end`, never fewer than 12
 * (shorter spans extend back from `end`), with missing months zero-filled.
 */
export function fillMonths(rows: MonthRow[], start: string, end: string): MonthRow[] {
  const byMonth = new Map(rows.map((row) => [row.month, row]));
  const index = (month: string) => Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7)) - 1;
  const last = index(end);
  const first = Math.min(index(start), last - 11);
  return Array.from({ length: last - first + 1 }, (_, offset) => {
    const value = first + offset;
    const month = `${String(Math.floor(value / 12)).padStart(4, "0")}-${String((value % 12) + 1).padStart(2, "0")}`;
    return byMonth.get(month) ?? { month, albums: 0, listens: 0 };
  });
}

/** Legend for the accent bar. Hidden when nothing has been logged, so an empty chart never claims a peak. */
export function PeakKey({ bars, per = "mo" }: { bars: Bar[]; per?: string }) {
  const peak = Math.max(0, ...bars.map((bar) => bar.value));
  if (!peak) return null;
  return <span className="st-peak-key"><i aria-hidden="true" />peak {peak}/{per}</span>;
}

function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.round(entry.contentRect.width)));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
}

/** Smallest round ceiling whose midpoint is a whole number, so every axis label is an integer count. */
function niceMax(value: number) {
  if (value <= 4) return Math.max(1, Math.ceil(value));
  const step = 10 ** Math.floor(Math.log10(value));
  for (const multiple of [1, 2, 3, 4, 5, 6, 8, 10]) {
    const max = multiple * step;
    if (max >= value && Number.isInteger(max / 2)) return max;
  }
  return 2 * Math.ceil(value / 2);
}

/** Every integer up to 4, otherwise zero, midpoint and top. */
function axisTicks(max: number) {
  return max <= 4 ? Array.from({ length: max + 1 }, (_, index) => index) : [0, max / 2, max];
}

/**
 * Pixel-accurate SVG bar chart: measured width, so text never stretches. Each populated bar can
 * optionally respond to click/Enter/Space for crate drilldowns.
 */
export function BarChart({
  bars,
  label,
  height = 190,
  unit,
  marker,
  showMarkerLabel = false,
  highlight = "max",
  selectedKey = null,
  onSelectBar,
}: {
  bars: Bar[];
  label: string;
  height?: number;
  unit: string;
  /** value is in bar-index units (bar i is centered at i). */
  marker?: { value: number; label: string } | null;
  showMarkerLabel?: boolean;
  highlight?: "max" | "last" | "none";
  selectedKey?: string | null;
  onSelectBar?: (bar: Bar) => void;
}) {
  const [wrap, width] = useWidth<HTMLDivElement>();
  const [active, setActive] = useState<number | null>(null);
  const top = marker && showMarkerLabel ? 30 : 14;
  const bottom = 26;
  const left = 30;
  const plotH = height - top - bottom;
  const plotW = Math.max(0, width - left);
  const max = niceMax(Math.max(0, ...bars.map((bar) => bar.value)));
  const slot = bars.length ? plotW / bars.length : 0;
  const barW = Math.min(42, slot * 0.68);
  const peak = Math.max(...bars.map((bar) => bar.value));
  const y = (value: number) => top + plotH - (value / max) * plotH;
  const ticks = axisTicks(max);
  const markerX = marker ? left + slot * (Math.min(bars.length - 1, Math.max(0, marker.value)) + 0.5) : 0;
  let tickEdge = 0;
  const visibleTicks = new Map<number, string>();
  for (const [index, bar] of bars.entries()) {
    const tick = bar.tick ?? bar.label;
    const center = left + slot * (index + 0.5);
    const halfWidth = tick.length * 3;
    if (!tick || center - halfWidth < tickEdge || center + halfWidth > width) continue;
    tickEdge = center + halfWidth + 5;
    visibleTicks.set(index, tick);
  }
  const tip = active === null ? null : bars[active];

  return (
    <div ref={wrap} className="st-chart" onPointerLeave={() => setActive(null)}>
      {width > 0 && (
        <svg width={width} height={height} role="group" aria-label={marker ? `${label}, ${marker.label}` : label}>
          {ticks.map((tick) => (
            <g key={tick}>
              <line className="st-gridline" x1={left} x2={width} y1={y(tick)} y2={y(tick)} />
              <text className="st-axis" x={left - 8} y={y(tick)} dy="0.32em" textAnchor="end">{tick}</text>
            </g>
          ))}
          {bars.map((bar, index) => {
            const x = left + slot * index + (slot - barW) / 2;
            const h = Math.max(bar.value > 0 ? 2 : 0, top + plotH - y(bar.value));
            const tick = visibleTicks.get(index);
            const clickable = Boolean(onSelectBar && bar.value > 0);
            const isSelected = selectedKey === bar.key;
            return (
              <g
                key={bar.key}
                className="st-bar-g"
                tabIndex={0}
                role={clickable ? "button" : "img"}
                aria-label={`${bar.label}: ${bar.value} ${unit}. ${bar.detail}`}
                aria-pressed={clickable ? isSelected : undefined}
                data-clickable={clickable || undefined}
                data-selected={isSelected || undefined}
                data-active={(active === index || isSelected) || undefined}
                data-dim={((active !== null && active !== index) || (active === null && selectedKey !== null && !isSelected)) || undefined}
                data-peak={(highlight === "max" ? bar.value > 0 && bar.value === peak : highlight === "last" && index === bars.length - 1) || undefined}
                onPointerEnter={() => setActive(index)}
                onFocus={() => setActive(index)}
                onBlur={() => setActive(null)}
                onClick={clickable ? () => onSelectBar?.(bar) : undefined}
                onKeyDown={clickable ? (event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    onSelectBar?.(bar);
                  }
                } : undefined}
              >
                <rect className="st-hit" x={left + slot * index} y={top} width={slot} height={plotH} />
                <rect className="st-bar" x={x} y={top + plotH - h} width={barW} height={h} rx={Math.min(3, barW / 3)} />
                {tick && <text className="st-axis" x={x + barW / 2} y={height - 8} textAnchor="middle">{tick}</text>}
              </g>
            );
          })}
          {marker && (
            <g className="st-marker" aria-hidden="true">
              <line x1={markerX} x2={markerX} y1={top - 6} y2={top + plotH} />
              {showMarkerLabel && (
                <text x={Math.max(42, Math.min(width - 42, markerX))} y={12} textAnchor="middle">{marker.label}</text>
              )}
            </g>
          )}
        </svg>
      )}
      {tip && active !== null && (
        <div
          className="st-tip mono" aria-hidden="true"
          style={{ left: Math.min(Math.max(left + slot * active + slot / 2, 76), Math.max(76, width - 76)), top: y(tip.value) }}
        >
          <b>{tip.label}</b> {tip.value} {unit}
          <span>{tip.detail}</span>
        </div>
      )}
    </div>
  );
}
