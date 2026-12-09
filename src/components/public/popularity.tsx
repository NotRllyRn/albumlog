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

const compactNumber = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });

export function formatPlays(value: string | null) {
  const plays = Number(value);
  if (!value || !Number.isFinite(plays)) return null;
  return `${compactNumber.format(plays)} plays`;
}

export function formatPopularitySummary(album: {
  lastfmListeners?: string | null;
  lastfmPlaycount?: string | null;
  deezerFans?: number | null;
}) {
  const parts: string[] = [];
  const listeners = album.lastfmListeners ? Number(album.lastfmListeners) : NaN;
  const plays = album.lastfmPlaycount ? Number(album.lastfmPlaycount) : NaN;
  if (Number.isFinite(listeners) && listeners > 0) {
    parts.push(`${compactNumber.format(listeners)} Last.fm listeners`);
  } else if (Number.isFinite(plays) && plays > 0) {
    parts.push(`${compactNumber.format(plays)} Last.fm plays`);
  }
  if (typeof album.deezerFans === "number" && Number.isFinite(album.deezerFans) && album.deezerFans > 0) {
    parts.push(`${compactNumber.format(album.deezerFans)} Deezer fans`);
  }
  return parts.length ? parts.join(" · ") : null;
}

/** Five-bar meter from the album's combined popularity score (level 0 = no popularity data). */
export function PopularityMeter({ level, plays }: { level: number; plays: string | null }) {
  const label = level
    ? `Popularity ${level} of 5${plays ? ` · ${plays}` : ""}`
    : "Popularity unknown · no popularity data";
  return (
    <span className="pop-meter" role="img" aria-label={label} title={label} data-tooltip={label} data-level={level}>
      {[1, 2, 3, 4, 5].map((bar) => <span key={bar} data-on={bar <= level || undefined} />)}
    </span>
  );
}

export function popularityLevels<T extends {
  id: string;
  popularityScore?: number | null;
  lastfmListeners?: string | null;
  lastfmPlaycount: string | null;
  deezerFans?: number | null;
}>(albums: T[]) {
  const result = new Map<string, number>();
  const fallback: Array<{ id: string; value: number }> = [];
  for (const album of albums) {
    if (typeof album.popularityScore === "number" && Number.isFinite(album.popularityScore)) {
      const level = Math.max(1, Math.min(5, Math.ceil(album.popularityScore * 5)));
      result.set(album.id, level);
      continue;
    }
    const raw = album.lastfmListeners ?? album.lastfmPlaycount ?? (album.deezerFans != null ? String(album.deezerFans) : null);
    if (raw !== null && Number.isFinite(Number(raw))) {
      fallback.push({ id: album.id, value: Number(raw) });
    }
  }
  if (fallback.length) {
    fallback.sort((a, b) => b.value - a.value);
    fallback.forEach(({ id }, rank) => {
      result.set(id, 5 - Math.floor((rank / fallback.length) * 5));
    });
  }
  return result;
}
