"use client";

import { Dices, Disc3, ExternalLink, LoaderCircle, Search, X } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { AlbumSheetHost, type SheetSeed } from "@/components/public/album-sheet-host";
import { CoverArt, VinylDisc, artistLine } from "@/components/public/cover-art";
import { PopularityFocus, PopularityMeter, formatPopularitySummary, popularityLevels } from "@/components/public/popularity";
import { prefersReducedMotion } from "@/components/public/theme";
import type { Json, QueueAlbum } from "@/components/public/types";
import type { getListenToPage, getRandomListenTo } from "@/lib/public-discovery";

type Pick = { album: QueueAlbum; focus: number };

function year(album: QueueAlbum) {
  return album.releaseYear ? String(album.releaseYear) : null;
}

export function PickedRecord({ album, title = "Tonight’s pick", onLocate, onInspect, compact = false }: {
  album: QueueAlbum; title?: string; onLocate?: () => void; onInspect?: () => void; compact?: boolean;
}) {
  return (
    <div className={`picked-record${compact ? " is-compact" : ""}`} aria-live="polite">
      <div className="picked-art">
        <VinylDisc album={album} className="picked-vinyl" loadLabel />
        <div className="picked-sleeve">
          <CoverArt album={album} artists={album.artists} sizes={compact ? "84px" : "168px"} thumbWidth={compact ? 192 : 320} eager />
        </div>
      </div>
      <div className="picked-info">
        <span className="section-label">{title}</span>
        <h2 className="picked-title">{album.title}</h2>
        <p className="picked-artist">{artistLine(album.artists)}{year(album) && <span className="picked-year num"> · {year(album)}</span>}</p>
        <div className="picked-actions">
          {onInspect ? (
            <button type="button" className="btn-secondary" onClick={onInspect}><Disc3 aria-hidden="true" />Inspect record</button>
          ) : (
            <Link href={`/?album=${encodeURIComponent(album.slug)}`} className="btn-secondary"><Disc3 aria-hidden="true" />Inspect record</Link>
          )}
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

function LoggedEditionLink({ edition, onInspect }: {
  edition: NonNullable<QueueAlbum["loggedEdition"]>;
  onInspect: () => void;
}) {
  const label = `${edition.title}${edition.releaseYear ? ` (${edition.releaseYear})` : ""}`;
  const many = edition.count > 1;
  return (
    <button
      type="button"
      onClick={onInspect}
      className="queue-logged-edition"
      title={many ? `${edition.count} other editions logged. Opens ${label}` : `Other edition: ${label}`}
      aria-label={many ? `${edition.count} other editions already logged, open ${label}` : `Already logged as ${label}`}
    >{many ? `${edition.count} editions logged` : "Already logged"}</button>
  );
}

const PAGE_SIZE = 24;

export function ListenToQueue({ initialAlbums, total: initialTotal }: { initialAlbums: QueueAlbum[]; total: number }) {
  const [queue, setQueue] = useState(() => ({
    albums: initialAlbums, total: initialTotal, page: 1, hasMore: initialAlbums.length < initialTotal,
  }));
  const { albums, total, page, hasMore } = queue;
  const [searchText, setSearchText] = useState("");
  const [activeQuery, setActiveQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [pageError, setPageError] = useState(false);
  const [focus, setFocus] = useState(50);
  const [pick, setPick] = useState<Pick | null>(null);
  const [shuffleId, setShuffleId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sheetSeed, setSheetSeed] = useState<SheetSeed | null>(null);
  const request = useRef<AbortController | null>(null);
  const pageRequest = useRef<AbortController | null>(null);
  const searchRequest = useRef<AbortController | null>(null);
  const loadMoreRef = useRef<HTMLDivElement>(null);
  const activeQueryRef = useRef("");
  const levels = useMemo(() => popularityLevels(albums), [albums]);

  useEffect(() => () => {
    request.current?.abort();
    pageRequest.current?.abort();
    searchRequest.current?.abort();
  }, []);

  // Server-side search across the full Listen-to queue when typing 2+ characters.
  useEffect(() => {
    const trimmed = searchText.trim();
    const nextQuery = [...trimmed].length >= 2 ? trimmed : "";
    if (nextQuery === activeQuery) {
      // Abort any superseded in-flight search (e.g. typed "Radiohead" then reverted to "Coldplay").
      searchRequest.current?.abort();
      return;
    }
    // Cancel any in-flight pagination immediately so stale pages can never merge into search results.
    pageRequest.current?.abort();
    const timer = window.setTimeout(() => {
      searchRequest.current?.abort();
      pageRequest.current?.abort();
      pageRequest.current = null;
      setLoadingMore(false);
      if (!nextQuery) {
        activeQueryRef.current = "";
        setActiveQuery("");
        setSearching(false);
        setQueue({ albums: initialAlbums, total: initialTotal, page: 1, hasMore: initialAlbums.length < initialTotal });
        return;
      }
      const controller = new AbortController();
      searchRequest.current = controller;
      setSearching(true);
      setPageError(false);
      fetch(`/api/listen-to?page=1&limit=${PAGE_SIZE}&q=${encodeURIComponent(nextQuery)}`, { cache: "no-store", signal: controller.signal })
        .then((res) => (res.ok ? res.json() : Promise.reject(new Error())))
        .then((body: Json<Awaited<ReturnType<typeof getListenToPage>>>) => {
          if (controller.signal.aborted) return;
          activeQueryRef.current = nextQuery;
          setActiveQuery(nextQuery);
          setQueue({ albums: body.albums, total: body.total, page: body.page, hasMore: body.hasMore });
        })
        .catch(() => {
          if (!controller.signal.aborted) setPageError(true);
        })
        .finally(() => {
          if (searchRequest.current === controller) {
            searchRequest.current = null;
            setSearching(false);
          }
        });
    }, 220);
    return () => window.clearTimeout(timer);
  }, [searchText, activeQuery, initialAlbums, initialTotal]);

  async function pickRandom() {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setBusy(true);
    setError(null);
    let shuffleTimer = 0;
    if (!prefersReducedMotion() && albums.length > 1) {
      let step = 0;
      shuffleTimer = window.setInterval(() => {
        const candidate = albums[(step * 5 + Math.floor(Math.random() * albums.length)) % albums.length];
        if (candidate) setShuffleId(candidate.id);
        step++;
      }, 95);
    }
    try {
      const response = await fetch(`/api/listen-to/random?popularityFocus=${focus}`, { cache: "no-store", signal });
      if (!response.ok) throw new Error();
      const body = await response.json() as Json<Awaited<ReturnType<typeof getRandomListenTo>>>;
      if (signal.aborted) return;
      if (!activeQueryRef.current) {
        setQueue((current) => ({
          ...current,
          total: body.totalQueued,
          hasMore: current.hasMore && current.page * PAGE_SIZE < body.totalQueued,
        }));
      }
      setPick(body.album ? { album: body.album, focus } : null);
      if (!body.album) setError("The queue is empty right now.");
    } catch {
      if (!signal.aborted) setError("Couldn’t load a random pick. Try again.");
    } finally {
      window.clearInterval(shuffleTimer);
      setShuffleId(null);
      request.current = null;
      if (!signal.aborted) setBusy(false);
    }
  }

  const loadMore = useCallback(async () => {
    if (pageRequest.current || !hasMore || searching) return;
    const requestQuery = activeQuery;
    const controller = new AbortController();
    pageRequest.current = controller;
    const { signal } = controller;
    setLoadingMore(true);
    setPageError(false);
    try {
      const qParam = requestQuery ? `&q=${encodeURIComponent(requestQuery)}` : "";
      const response = await fetch(`/api/listen-to?page=${page + 1}&limit=${PAGE_SIZE}${qParam}`, { cache: "no-store", signal });
      if (!response.ok) throw new Error();
      const body = await response.json() as Json<Awaited<ReturnType<typeof getListenToPage>>>;
      if (signal.aborted || activeQueryRef.current !== requestQuery) return;
      setQueue((current) => {
        const merged = new Map(current.albums.map((album) => [album.id, album]));
        const prevSize = merged.size;
        for (const album of body.albums) merged.set(album.id, album);
        return {
          albums: [...merged.values()],
          total: body.total,
          page: body.page,
          hasMore: body.hasMore && merged.size > prevSize,
        };
      });
    } catch {
      if (!signal.aborted && activeQueryRef.current === requestQuery) setPageError(true);
    } finally {
      if (pageRequest.current === controller) {
        pageRequest.current = null;
        setLoadingMore(false);
      }
    }
  }, [hasMore, searching, activeQuery, page]);

  useEffect(() => {
    const sentinel = loadMoreRef.current;
    if (!sentinel || !hasMore || loadingMore || searching || pageError) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) void loadMore();
      },
      { rootMargin: "200px 0px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMore, loadingMore, searching, pageError, loadMore]);

  return (
    <div className="queue-page">
      <header className="queue-head">
        <div className="catalog-intro">
          <h1 id="queue-title" className="catalog-title">Listen-to</h1>
          <p className="catalog-lede">
            <span className="num">{total.toLocaleString("en-US")}</span>
            {activeQuery && <span> matching “{activeQuery}”</span>}
          </p>
        </div>
        <div className="search-box queue-search">
          <Search className="search-icon" aria-hidden="true" />
          <input
            type="search"
            className="search-input"
            value={searchText}
            maxLength={120}
            placeholder="Search queued albums or artists…"
            aria-label="Search queued albums or artists"
            onChange={(event) => setSearchText(event.target.value)}
          />
          {searchText && (
            <button type="button" className="search-clear" aria-label="Clear search" onClick={() => setSearchText("")}>
              <X aria-hidden="true" />
            </button>
          )}
        </div>
      </header>

      <section className="picker-strip" data-picked={pick ? "" : undefined} aria-label="Random record picker">
        <div className="picker-strip-controls">
          <PopularityFocus value={focus} onChange={setFocus} />
          <div className="picker-strip-cta">
            <button type="button" className="btn-primary pick-btn" onClick={pickRandom} disabled={busy || !initialTotal}>
              {busy ? <LoaderCircle className="spin" aria-hidden="true" /> : <Dices aria-hidden="true" />}
              {busy ? "Digging…" : pick ? "Spin again" : activeQuery ? "Pick from all" : "Pick random"}
            </button>
            {error && <p className="picker-error" role="alert">{error}</p>}
          </div>
        </div>
        {pick && (
          <div className="picker-strip-result">
            <PickedRecord
              key={pick.album.id}
              album={pick.album}
              compact
              onInspect={() => setSheetSeed(pick.album)}
            />
          </div>
        )}
      </section>

      {!total && !searching ? (
        <div className="empty-state">
          <h2>{activeQuery ? "No queued matches" : "Queue is empty"}</h2>
          {activeQuery ? (
            <button type="button" className="btn-secondary" onClick={() => setSearchText("")}>Clear search</button>
          ) : (
            <Link href="/graph" className="btn-secondary">Open graph</Link>
          )}
        </div>
      ) : (
        <>
          <ul className="queue-grid" aria-label="Queued records" data-loading={searching || undefined}>
            {albums.map((album, index) => {
              const state = shuffleId === album.id ? "shuffle" : pick?.album.id === album.id ? "picked" : undefined;
              const summary = formatPopularitySummary(album);
              return (
                <li key={album.id} data-queue-id={album.id} data-state={state} className="queue-item">
                  <button
                    type="button"
                    className="queue-card"
                    onClick={() => setSheetSeed(album)}
                  >
                    <span className="queue-cover">
                      <CoverArt
                        album={album}
                        artists={album.artists}
                        sizes="(max-width: 639px) 44vw, 220px"
                        thumbWidth={320}
                        eager={index < 4}
                      />
                      <span className="queue-stamp" aria-hidden="true">Queued</span>
                    </span>
                    <span className="queue-title">{album.title}</span>
                    <span className="queue-artist">{artistLine(album.artists)}</span>
                    <span className="queue-meta">
                      <span className="num">{year(album) ?? "—"}</span>
                      <PopularityMeter level={levels.get(album.id) ?? 0} plays={summary} />
                    </span>
                  </button>
                  {album.loggedEdition && (
                    <LoggedEditionLink
                      edition={album.loggedEdition}
                      onInspect={() => setSheetSeed({
                        id: "",
                        slug: album.loggedEdition!.slug,
                        title: album.loggedEdition!.title,
                        status: "pending_review",
                        rating: null,
                        coverPath: null,
                        coverUrl: null,
                        artists: album.artists,
                      })}
                    />
                  )}
                </li>
              );
            })}
          </ul>
          {pageError && <p className="picker-error" role="alert">Couldn’t load more records. Try again.</p>}
          {hasMore && (
            <div ref={loadMoreRef} className="load-more" aria-live="polite">
              {pageError ? (
                <button type="button" className="btn-secondary" onClick={() => void loadMore()}>
                  Try again
                </button>
              ) : loadingMore ? (
                <span className="load-more-status">
                  <LoaderCircle size={15} aria-hidden="true" />
                  Loading more records…
                </span>
              ) : null}
            </div>
          )}
        </>
      )}

      <AlbumSheetHost seed={sheetSeed} onClose={() => setSheetSeed(null)} />
    </div>
  );
}
