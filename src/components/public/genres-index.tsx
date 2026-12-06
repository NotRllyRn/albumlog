"use client";

import { List, Orbit, Shuffle } from "lucide-react";
import Link from "next/link";
import { useDeferredValue, useMemo, useState, type CSSProperties } from "react";

import { BubbleField } from "@/components/public/bubble-field";
import { albumHue } from "@/components/public/cover-art";
import { IndexEmpty, IndexSearch, ViewToggle, normalizeName, plural } from "@/components/public/discovery-index";
import type { PublicGenre } from "@/components/public/types";

type View = "field" | "list";
const fieldLimit = 90;
const views = [
  { value: "field" as const, label: "Bubbles", icon: <Orbit aria-hidden="true" /> },
  { value: "list" as const, label: "List", icon: <List aria-hidden="true" /> },
];

// Warm editorial inks: vermilion, amber, teal, ochre, olive, plum, slate, rust.
const tones = ["#b8482f", "#b0741c", "#2a7a6e", "#9e7a2a", "#667a3a", "#7d4a68", "#4f6478", "#a35a3c"];

export function tone(genre: Pick<PublicGenre, "slug" | "colorToken">) {
  return genre.colorToken && /^#[\da-f]{6}$/i.test(genre.colorToken) ? genre.colorToken : tones[albumHue(genre.slug) % tones.length];
}

export function genreHref(slug: string) {
  return `/?genre=${encodeURIComponent(slug)}`;
}

export function GenresIndex({ genres }: { genres: PublicGenre[] }) {
  const [query, setQuery] = useState("");
  const [view, setView] = useState<View>("field");
  const [shuffleKey, setShuffleKey] = useState(0);
  const deferred = useDeferredValue(query);
  const needle = normalizeName(deferred);

  const ranked = useMemo(
    () => [...genres].sort((a, b) => b.albumCount - a.albumCount || a.name.localeCompare(b.name)),
    [genres],
  );
  const shown = useMemo(
    () => needle ? ranked.filter(({ name }) => normalizeName(name).includes(needle)) : ranked,
    [ranked, needle],
  );
  const most = ranked[0]?.albumCount ?? 1;

  return (
    <div className="index-page">
      <header className="catalog-intro">
        <h1 className="catalog-title">Genres</h1>
        <p className="catalog-lede">
          <span className="num">{genres.length.toLocaleString("en-US")}</span> genres
          {ranked[0] && <><span className="dot" aria-hidden="true">·</span>most logged: <span className="num">{ranked[0].name}</span></>}
        </p>
      </header>

      <div className="index-toolbar">
        <IndexSearch value={query} onChange={setQuery} placeholder="Search genres…" label="Search genres" />
        <div className="toolbar-actions">
          {view === "field" && shown.length > 1 && (
            <button
              type="button"
              className="reshuffle-btn"
              onClick={() => setShuffleKey((count) => count + 1)}
              aria-label="Reshuffle genre bubbles"
            >
              <Shuffle aria-hidden="true" />
              <span>Reshuffle</span>
            </button>
          )}
          <ViewToggle value={view} options={views} onChange={setView} />
        </div>
      </div>
      <p className="index-hint" aria-live="polite">
        {needle ? `${plural(shown.length, "match")} for “${deferred.trim()}”` : view === "field"
          ? `Sized by albums tagged. Drag bubbles around; click one to filter the crate.${shown.length > fieldLimit ? ` Showing the ${fieldLimit} biggest; List shows all.` : ""}`
          : "Ranked by albums tagged. Click a genre to filter the crate."}
      </p>

      {!shown.length ? <IndexEmpty query={deferred.trim()} onClear={() => setQuery("")} /> : view === "field" ? (
        <BubbleField
          label="Genres, sized by album count"
          reshuffleKey={shuffleKey}
          bubbles={shown.slice(0, fieldLimit).map((genre) => ({
            key: genre.id, href: genreHref(genre.slug), weight: genre.albumCount, className: "genre-bubble",
            label: `${genre.name}, ${plural(genre.albumCount, "album")}`,
            style: { "--tone": tone(genre) } as CSSProperties,
            children: (
              <>
                <span className="genre-bubble-name">{genre.name}</span>
                <span className="genre-bubble-count num">{genre.albumCount}</span>
              </>
            ),
          }))}
        />
      ) : (
        <ul className="index-list genre-list">
          <li className="index-list-head" aria-hidden="true"><span /><span>Genre</span><span /><span>Albums</span></li>
          {shown.map((genre) => (
            <li key={genre.id}>
              <Link href={genreHref(genre.slug)} className="index-row" style={{ "--tone": tone(genre) } as CSSProperties}>
                <span className="genre-swatch" aria-hidden="true" />
                <span className="index-row-name">{genre.name}</span>
                <span className="genre-meter" aria-hidden="true">
                  <span style={{ width: `${Math.max(3, (genre.albumCount / most) * 100)}%` }} />
                </span>
                <span className="index-row-count num">{genre.albumCount}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
