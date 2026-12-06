"use client";

import { LayoutGrid, List, Orbit, Shuffle } from "lucide-react";
import Link from "next/link";
import { useDeferredValue, useMemo, useState } from "react";

import { BubbleField } from "@/components/public/bubble-field";
import { albumHue } from "@/components/public/cover-art";
import { IndexEmpty, IndexSearch, ViewToggle, normalizeName, plural } from "@/components/public/discovery-index";
import type { PublicArtist } from "@/components/public/types";
import { formatRating } from "@/lib/catalog-filters";
import { mediaUrl } from "@/lib/media-path";

type View = "field" | "grid" | "list";
const fieldLimit = 120;
const views = [
  { value: "field" as const, label: "Field", icon: <Orbit aria-hidden="true" /> },
  { value: "grid" as const, label: "Grid", icon: <LayoutGrid aria-hidden="true" /> },
  { value: "list" as const, label: "List", icon: <List aria-hidden="true" /> },
];

export function artistHref(slug: string) {
  return `/?artist=${encodeURIComponent(slug)}`;
}

function portraitSrc(artist: PublicArtist) {
  return mediaUrl(artist.imagePath) ?? (artist.imageUrl?.startsWith("https://") ? artist.imageUrl : null);
}

function initials(name: string) {
  const words = name.replace(/^the\s+/i, "").split(/\s+/).filter(Boolean);
  return (words.length > 1 ? words[0][0] + words[1][0] : (words[0] ?? "?").slice(0, 2)).toUpperCase();
}

function Portrait({ artist }: { artist: PublicArtist }) {
  const src = portraitSrc(artist);
  const [failed, setFailed] = useState<string | null>(null);
  if (!src || failed === src) {
    return (
      <span className="portrait-fallback" style={{ "--hue": albumHue(artist.slug) } as React.CSSProperties} aria-hidden="true">
        {initials(artist.name)}
      </span>
    );
  }
  // eslint-disable-next-line @next/next/no-img-element
  return <img className="portrait-img" src={src} alt="" loading="lazy" decoding="async" draggable={false} onError={() => setFailed(src)} />;
}

function describe(artist: PublicArtist) {
  const rating = formatRating(artist.avgRating);
  return `${plural(artist.albumCount, "album")}${rating ? ` · avg ${rating}` : ""}`;
}

export function ArtistsIndex({ artists }: { artists: PublicArtist[] }) {
  const [query, setQuery] = useState("");
  const [view, setView] = useState<View>("field");
  const [shuffleKey, setShuffleKey] = useState(0);
  const deferred = useDeferredValue(query);
  const needle = normalizeName(deferred);

  const shown = useMemo(
    () => needle ? artists.filter(({ name }) => normalizeName(name).includes(needle)) : artists,
    [artists, needle],
  );
  const heaviest = useMemo(
    () => [...shown].sort((a, b) => b.albumCount - a.albumCount || a.name.localeCompare(b.name)).slice(0, fieldLimit),
    [shown],
  );
  const records = artists.reduce((sum, { albumCount }) => sum + albumCount, 0);

  return (
    <div className="index-page">
      <header className="catalog-intro">
        <h1 className="catalog-title">Artists</h1>
        <p className="catalog-lede">
          <span className="num">{artists.length.toLocaleString("en-US")}</span> artists
          <span className="dot" aria-hidden="true">·</span>
          <span className="num">{records.toLocaleString("en-US")}</span> credits in the crate
        </p>
      </header>

      <div className="index-toolbar">
        <IndexSearch value={query} onChange={setQuery} placeholder="Search artists…" label="Search artists" />
        <div className="toolbar-actions">
          {view === "field" && heaviest.length > 1 && (
            <button
              type="button"
              className="reshuffle-btn"
              onClick={() => setShuffleKey((count) => count + 1)}
              aria-label="Reshuffle artist bubbles"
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
          ? `Sized by albums logged. Drag portraits around; click one to open their records.${shown.length > fieldLimit ? ` Showing the ${fieldLimit} most-logged; switch to Grid or List for everyone.` : ""}`
          : "Click an artist to open their records in the crate."}
      </p>

      {!shown.length ? <IndexEmpty query={deferred.trim()} onClear={() => setQuery("")} /> : view === "field" ? (
        <BubbleField
          label="Artists, sized by album count"
          reshuffleKey={shuffleKey}
          bubbles={heaviest.map((artist) => ({
            key: artist.id, href: artistHref(artist.slug), weight: artist.albumCount, className: "artist-bubble",
            label: `${artist.name}, ${describe(artist)}`,
            children: (
              <>
                <span className="artist-bubble-face"><Portrait artist={artist} /></span>
                <span className="artist-bubble-name">
                  <span className="artist-bubble-title">{artist.name}</span>
                  <span className="artist-bubble-count num" aria-hidden="true">· {artist.albumCount}</span>
                </span>
              </>
            ),
          }))}
        />
      ) : view === "grid" ? (
        <ul className="artist-grid">
          {shown.map((artist) => (
            <li key={artist.id}>
              <Link href={artistHref(artist.slug)} className="artist-card">
                <span className="artist-card-face"><Portrait artist={artist} /></span>
                <span className="artist-card-name">{artist.name}</span>
                <span className="artist-card-meta">{describe(artist)}</span>
              </Link>
            </li>
          ))}
        </ul>
      ) : (
        <ul className="index-list">
          <li className="index-list-head" aria-hidden="true">
            <span /><span>Artist</span><span>Avg</span><span>Albums</span>
          </li>
          {shown.map((artist) => (
            <li key={artist.id}>
              <Link href={artistHref(artist.slug)} className="index-row">
                <span className="index-row-face"><Portrait artist={artist} /></span>
                <span className="index-row-name">{artist.name}</span>
                <span className="index-row-meta num">{formatRating(artist.avgRating) ?? "—"}</span>
                <span className="index-row-count num">{artist.albumCount}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
