"use client";

import { Dices, ExternalLink, Disc3, LoaderCircle } from "lucide-react";
import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";

import { CoverArt, VinylDisc, artistLine } from "@/components/public/cover-art";
import { PopularityFocus, PopularityMeter, formatPopularitySummary, popularityLevels } from "@/components/public/popularity";
import type { Json, QueueAlbum } from "@/components/public/types";
import type { getListenToPage, getRandomListenTo } from "@/lib/public-discovery";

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
          <Link href={`/?album=${encodeURIComponent(album.slug)}`} className="btn-secondary"><Disc3 aria-hidden="true" />Inspect record</Link>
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

function LoggedEditionLink({ edition }: { edition: NonNullable<QueueAlbum["loggedEdition"]> }) {
  const label = `${edition.title}${edition.releaseYear ? ` (${edition.releaseYear})` : ""}`;
  const many = edition.count > 1;
  return (
    <Link
      href={`/?album=${encodeURIComponent(edition.slug)}`}
      className="queue-logged-edition"
      title={many ? `${edition.count} other editions logged. Opens ${label}` : `Other edition: ${label}`}
      aria-label={many ? `${edition.count} other editions already logged, open ${label}` : `Already logged as ${label}`}
    >{many ? `${edition.count} editions logged` : "Already logged"}</Link>
  );
}

const PAGE_SIZE = 48;

export function ListenToQueue({ initialAlbums, total: initialTotal }: { initialAlbums: QueueAlbum[]; total: number }) {
  const [queue, setQueue] = useState(() => ({
    albums: initialAlbums, total: initialTotal, page: 1, hasMore: initialAlbums.length < initialTotal,
  }));
  const { albums, total, page, hasMore } = queue;
  const [loadingMore, setLoadingMore] = useState(false);
  const [pageError, setPageError] = useState(false);
  const [focus, setFocus] = useState(50);
  const [pick, setPick] = useState<Pick | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  const pageRequest = useRef<AbortController | null>(null);
  const levels = useMemo(() => popularityLevels(albums), [albums]);

  useEffect(() => () => {
    request.current?.abort();
    pageRequest.current?.abort();
  }, []);

  async function pickRandom() {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(`/api/listen-to/random?popularityFocus=${focus}`, { cache: "no-store", signal });
      if (!response.ok) throw new Error();
      const body = await response.json() as Json<Awaited<ReturnType<typeof getRandomListenTo>>>;
      if (signal.aborted) return;
      setQueue((current) => ({
        ...current,
        total: body.totalQueued,
        hasMore: current.hasMore && current.page * PAGE_SIZE < body.totalQueued,
      }));
      setPick(body.album ? { album: body.album, focus } : null);
      if (!body.album) setError("The queue is empty right now.");
    } catch {
      if (!signal.aborted) setError("Couldn’t load a random pick. Try again.");
    } finally {
      request.current = null;
      if (!signal.aborted) setBusy(false);
    }
  }

  async function loadMore() {
    if (pageRequest.current || !hasMore) return;
    const controller = new AbortController();
    pageRequest.current = controller;
    const { signal } = controller;
    setLoadingMore(true);
    setPageError(false);
    try {
      const response = await fetch(`/api/listen-to?page=${page + 1}&limit=${PAGE_SIZE}`, { cache: "no-store", signal });
      if (!response.ok) throw new Error();
      const body = await response.json() as Json<Awaited<ReturnType<typeof getListenToPage>>>;
      if (signal.aborted) return;
      setQueue((current) => {
        const merged = new Map(current.albums.map((album) => [album.id, album]));
        for (const album of body.albums) merged.set(album.id, album);
        return {
          albums: [...merged.values()],
          total: body.total,
          page: body.page,
          hasMore: body.hasMore,
        };
      });
    } catch {
      if (!signal.aborted) setPageError(true);
    } finally {
      pageRequest.current = null;
      if (!signal.aborted) setLoadingMore(false);
    }
  }

  return (
    <div className="queue-page">
      <header className="catalog-intro">
        <h1 id="queue-title" className="catalog-title">Listen-to</h1>
        <p className="catalog-lede">
          <span className="num">{total.toLocaleString("en-US")}</span>
        </p>
      </header>

      <section className="picker-strip" data-picked={pick ? "" : undefined} aria-label="Random record picker">
        <div className="picker-strip-controls">
          <PopularityFocus value={focus} onChange={setFocus} />
          <div className="picker-strip-cta">
            <button type="button" className="btn-primary pick-btn" onClick={pickRandom} disabled={busy || !total}>
              {busy ? <LoaderCircle className="spin" aria-hidden="true" /> : <Dices aria-hidden="true" />}
              {busy ? "Picking…" : pick ? "Pick again" : "Pick random"}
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

      {!total ? (
        <div className="empty-state">
          <h2>Queue is empty</h2>
          <Link href="/graph" className="btn-secondary">Open graph</Link>
        </div>
      ) : (
        <>
          <ul className="queue-grid" aria-label="Queued records">
            {albums.map((album) => {
              const state = pick?.album.id === album.id ? "picked" : undefined;
              const summary = formatPopularitySummary(album);
              return (
                <li key={album.id} data-queue-id={album.id} data-state={state} className="queue-item">
                  <Link href={`/?album=${encodeURIComponent(album.slug)}`} className="queue-card">
                    <span className="queue-cover">
                      <CoverArt album={album} artists={album.artists} sizes="220px" />
                      <span className="queue-stamp" aria-hidden="true">Queued</span>
                    </span>
                    <span className="queue-title">{album.title}</span>
                    <span className="queue-artist">{artistLine(album.artists)}</span>
                    <span className="queue-meta">
                      <span className="num">{year(album) ?? "—"}</span>
                      <PopularityMeter level={levels.get(album.id) ?? 0} plays={summary} />
                    </span>
                  </Link>
                  {album.loggedEdition && <LoggedEditionLink edition={album.loggedEdition} />}
                </li>
              );
            })}
          </ul>
          {pageError && <p className="picker-error" role="alert">Couldn’t load more records. Try again.</p>}
          {hasMore && (
            <div style={{ display: "flex", justifyContent: "center", padding: "24px 0 8px" }}>
              <button type="button" className="btn-secondary" onClick={loadMore} disabled={loadingMore}>
                {loadingMore ? "Loading…" : `Load more (${albums.length} of ${total.toLocaleString("en-US")})`}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
