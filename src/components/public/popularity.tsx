"use client";

import { useId } from "react";

import { popularityFocusLabel } from "@/lib/popularity";

export function PopularityFocus({ value, onChange }: { value: number; onChange: (value: number) => void }) {
  const id = useId();
  return (
    <div className="focus-control">
      <div className="focus-head">
        <label htmlFor={id} className="focus-label">Popularity focus</label>
        <span className="focus-readout num">{value} · {popularityFocusLabel(value)}</span>
      </div>
      <input
        id={id} type="range" className="focus-range" min={0} max={100} step={5} value={value}
        aria-valuetext={`${value}, ${popularityFocusLabel(value)}`}
        style={{ "--fill": `${value}%` } as React.CSSProperties}
        onChange={(event) => onChange(Number(event.target.value))}
      />
      <div className="focus-scale" aria-hidden="true"><span>Deep cuts</span><span>Balanced</span><span>Popular</span></div>
    </div>
  );
}

export function formatPlays(value: string | null) {
  const plays = Number(value);
  if (!value || !Number.isFinite(plays)) return null;
  return `${new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(plays)} plays`;
}

/** Five-bar meter from the album's Last.fm rank inside the queue (level 0 = no play data). */
export function PopularityMeter({ level, plays }: { level: number; plays: string | null }) {
  const label = level
    ? `Popularity ${level} of 5${plays ? ` · ${plays} on Last.fm` : ""}`
    : "Popularity unknown · no Last.fm play data";
  return (
    <span className="pop-meter" role="img" aria-label={label} title={label} data-tooltip={label} data-level={level}>
      {[1, 2, 3, 4, 5].map((bar) => <span key={bar} data-on={bar <= level || undefined} />)}
    </span>
  );
}

export function popularityLevels<T extends { id: string; lastfmPlaycount: string | null }>(albums: T[]) {
  const known = albums.filter(({ lastfmPlaycount }) => lastfmPlaycount !== null)
    .sort((a, b) => Number(b.lastfmPlaycount) - Number(a.lastfmPlaycount));
  return new Map(known.map(({ id }, rank) => [id, 5 - Math.floor((rank / known.length) * 5)]));
}
