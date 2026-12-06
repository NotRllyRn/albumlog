"use client";

import { Dices, ExternalLink, Disc3, LoaderCircle } from "lucide-react";
import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";

import { CoverArt, VinylDisc, artistLine } from "@/components/public/cover-art";
import { PopularityFocus, PopularityMeter, formatPlays, popularityLevels } from "@/components/public/popularity";
import { prefersReducedMotion } from "@/components/public/theme";
import type { QueueAlbum } from "@/components/public/types";

type Pick = { album: QueueAlbum; focus: number };

function year(album: QueueAlbum) {
  return album.releaseYear ? String(album.releaseYear) : null;
}

export function PickedRecord({ album, title = "Tonight’s pick", onLocate, compact = false }: {
  album: QueueAlbum; title?: string; onLocate?: () => void; compact?: boolean;
}) {
  return (
    <div className={`picked-record${compact ? " is-compact" : ""}`} aria-live="polite">
      <div className="picked-art">
        <VinylDisc album={album} className="picked-vinyl" />
        <div className="picked-sleeve"><CoverArt album={album} artists={album.artists} eager /></div>
      </div>
      <div className="picked-info">
        <span className="section-label">{title}</span>
        <h2 className="picked-title">{album.title}</h2>
        <p className="picked-artist">{artistLine(album.artists)}{year(album) && <span className="picked-year num"> · {year(album)}</span>}</p>
        <div className="picked-actions">
          <Link href={`/albums/${album.slug}`} className="btn-secondary"><Disc3 aria-hidden="true" />Inspect record</Link>
          {album.spotifyUrl?.startsWith("https://open.spotify.com/") && (
            <a href={album.spotifyUrl} className="btn-secondary external" target="_blank" rel="noreferrer">
              Open in Spotify<ExternalLink aria-hidden="true" />
            </a>
          )}
          {onLocate && <button type="button" className="btn-secondary" onClick={onLocate}>Locate in graph</button>}
        </div>
      </div>
    </div>
  );
}

export function ListenToQueue({ albums }: { albums: QueueAlbum[] }) {
  const [focus, setFocus] = useState(50);
  const [pick, setPick] = useState<Pick | null>(null);
  const [shuffling, setShuffling] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const timer = useRef(0);
  const request = useRef<AbortController | null>(null);
  const levels = useMemo(() => popularityLevels(albums), [albums]);

  useEffect(() => () => {
    request.current?.abort();
    window.clearInterval(timer.current);
  }, []);

  async function pickRandom() {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setBusy(true);
    setError(null);
    const reduced = prefersReducedMotion();
    const started = performance.now();
    if (!reduced && albums.length > 1) {
      // Flick through the crate while the server draws, so the pick lands with some ceremony.
      timer.current = window.setInterval(() => setShuffling(albums[Math.floor(Math.random() * albums.length)].id), 85);
    }
    try {
      const response = await fetch(`/api/listen-to/random?popularityFocus=${focus}`, { cache: "no-store", signal });
      if (!response.ok) throw new Error();
      const body = await response.json() as { album: QueueAlbum | null };
      if (!reduced) await new Promise((resolve) => setTimeout(resolve, Math.max(0, 900 - (performance.now() - started))));
      if (signal.aborted) return;
      if (!body.album) setError("The queue is empty right now.");
      else {
        setPick({ album: body.album, focus });
        const card = document.querySelector<HTMLElement>(`[data-queue-id="${CSS.escape(body.album.id)}"]`);
        card?.scrollIntoView({ block: "nearest", behavior: reduced ? "auto" : "smooth" });
      }
    } catch {
      if (!signal.aborted) setError("Couldn’t reach the crate. Try again.");
    } finally {
      window.clearInterval(timer.current);
      request.current = null;
      if (!signal.aborted) {
        setShuffling(null);
        setBusy(false);
      }
    }
  }

  return (
    <div className="queue-page">
      <header className="catalog-intro">
        <h1 id="queue-title" className="catalog-title">Listen-to</h1>
        <p className="catalog-lede">
          <span className="num">{albums.length.toLocaleString("en-US")}</span> records waiting for a first spin.
          Weight the picker toward deep cuts or crowd favorites.
        </p>
      </header>

      <section className="picker-strip" data-picked={pick ? "" : undefined} aria-label="Random record picker">
        <div className="picker-strip-controls">
          <PopularityFocus value={focus} onChange={setFocus} />
          <div className="picker-strip-cta">
            <button type="button" className="btn-primary pick-btn" onClick={pickRandom} disabled={busy || !albums.length}>
              {busy ? <LoaderCircle className="spin" aria-hidden="true" /> : <Dices aria-hidden="true" />}
              {busy ? "Digging…" : pick ? "Pick again" : "Pick random"}
            </button>
            {error && <p className="picker-error" role="alert">{error}</p>}
          </div>
        </div>
        {pick && (
          <div className="picker-strip-result">
            <PickedRecord key={pick.album.id} album={pick.album} compact />
          </div>
        )}
      </section>

      {!albums.length ? (
        <div className="empty-state">
          <h2>The queue is clear</h2>
          <p>Every record has been played. New finds land here first.</p>
          <Link href="/graph" className="btn-secondary">Discover from the graph</Link>
        </div>
      ) : (
        <ul className="queue-grid" aria-label="Queued records">
          {albums.map((album) => {
            const state = shuffling === album.id ? "shuffle" : !shuffling && pick?.album.id === album.id ? "picked" : undefined;
            const plays = formatPlays(album.lastfmPlaycount);
            return (
              <li key={album.id} data-queue-id={album.id} data-state={state} className="queue-item">
                <Link href={`/albums/${album.slug}`} className="queue-card">
                  <span className="queue-cover">
                    <CoverArt album={album} artists={album.artists} sizes="220px" />
                    <span className="queue-stamp" aria-hidden="true">Queued</span>
                  </span>
                  <span className="queue-title">{album.title}</span>
                  <span className="queue-artist">{artistLine(album.artists)}</span>
                  <span className="queue-meta">
                    <span className="num">{year(album) ?? "—"}</span>
                    <PopularityMeter level={levels.get(album.id) ?? 0} plays={plays} />
                  </span>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
