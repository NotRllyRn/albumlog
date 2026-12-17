"use client";

import { ArrowUpRight, List, LocateFixed, Maximize, Minus, Orbit, Plus, RotateCw, Search, X } from "lucide-react";
import Link from "next/link";
import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";

import { AlbumSheetHost, type SheetSeed } from "@/components/public/album-sheet-host";
import { AtlasCanvasEngine, type AtlasEdgeInput, type AtlasNodeInput } from "@/components/public/atlas-canvas";
import { albumHue, CoverArt } from "@/components/public/cover-art";
import {
  AtlasHoverTooltip, AtlasPagination, IndexEmpty, normalizeName, plural, ViewToggle,
  type AtlasTooltipHandle,
} from "@/components/public/discovery-index";
import { useTheme } from "@/components/public/theme";
import type { AtlasGenre, CompactGenresAtlas, PublicGenreDetail } from "@/components/public/types";
import { formatRating } from "@/lib/catalog-filters";
import { mediaUrl, type ThumbnailWidth } from "@/lib/media-path";

type View = "atlas" | "list";
type IndexedGenre = AtlasGenre & { searchKey: string };

const views = [
  { value: "atlas" as const, label: "Constellation", icon: <Orbit aria-hidden="true" /> },
  { value: "list" as const, label: "List", icon: <List aria-hidden="true" /> },
];

const LIST_PAGE_SIZE = 50;

// Warm editorial inks: vermilion, amber, teal, ochre, olive, plum, slate, rust.
const tones = ["#b8482f", "#b0741c", "#2a7a6e", "#9e7a2a", "#667a3a", "#7d4a68", "#4f6478", "#a35a3c"];

const genreDetailCache = new Map<string, PublicGenreDetail>();
function cacheGenreDetail(slug: string, data: PublicGenreDetail) {
  if (genreDetailCache.size >= 40) {
    const oldest = genreDetailCache.keys().next().value;
    if (oldest) genreDetailCache.delete(oldest);
  }
  genreDetailCache.set(slug, data);
}

export function tone(genre: Pick<AtlasGenre, "slug" | "colorToken">) {
  return genre.colorToken && /^#[\da-f]{6}$/i.test(genre.colorToken)
    ? genre.colorToken
    : tones[albumHue(genre.slug) % tones.length];
}

export function genreHref(slug: string) {
  return `/?genre=${encodeURIComponent(slug)}`;
}

function coverSrc(
  cover: { coverPath: string | null; coverUrl: string | null } | undefined,
  thumbWidth?: ThumbnailWidth,
) {
  if (!cover) return null;
  return mediaUrl(cover.coverPath, thumbWidth) ?? (cover.coverUrl?.startsWith("https://") ? cover.coverUrl : null);
}

function portraitSrc(
  artist: { imagePath: string | null; imageUrl: string | null },
  thumbWidth?: ThumbnailWidth,
) {
  return mediaUrl(artist.imagePath, thumbWidth) ?? (artist.imageUrl?.startsWith("https://") ? artist.imageUrl : null);
}

function initials(name: string) {
  const words = name.replace(/^the\s+/i, "").split(/\s+/).filter(Boolean);
  return (words.length > 1 ? words[0][0] + words[1][0] : (words[0] ?? "?").slice(0, 2)).toUpperCase();
}

function useGenreDetail(slug: string | null) {
  const [nonce, setNonce] = useState(0);
  const [state, setState] = useState<{ slug: string; data: PublicGenreDetail | null; failed: boolean } | null>(() =>
    slug && genreDetailCache.has(slug) ? { slug, data: genreDetailCache.get(slug)!, failed: false } : null,
  );
  useEffect(() => {
    if (!slug) return;
    const cached = genreDetailCache.get(slug);
    if (cached && nonce === 0) return;
    const abort = new AbortController();
    fetch(`/api/genres/${encodeURIComponent(slug)}`, { signal: abort.signal })
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(String(res.status)))))
      .then((data: PublicGenreDetail) => {
        if (!abort.signal.aborted) {
          cacheGenreDetail(slug, data);
          setState({ slug, data, failed: false });
        }
      })
      .catch(() => {
        if (!abort.signal.aborted) setState({ slug, data: null, failed: true });
      });
    return () => abort.abort();
  }, [slug, nonce]);

  const retry = useCallback(() => setNonce((n) => n + 1), []);
  if (!slug) return { detail: null, loading: false, failed: false, retry };
  const cached = genreDetailCache.get(slug);
  if (cached && state?.slug !== slug) return { detail: cached, loading: false, failed: false, retry };
  if (state?.slug !== slug) return { detail: null, loading: true, failed: false, retry };
  return { detail: state.data, loading: false, failed: state.failed, retry };
}

function useCompactViewport() {
  const [compact, setCompact] = useState(false);
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mql = window.matchMedia("(max-width: 639px)");
    const update = () => setCompact(mql.matches);
    update();
    mql.addEventListener("change", update);
    return () => mql.removeEventListener("change", update);
  }, []);
  return compact;
}

function GenreInspector({
  genre,
  onSelectGenre,
  onClose,
  standalone = false,
}: {
  genre: IndexedGenre;
  onSelectGenre: (id: string) => void;
  onClose: () => void;
  standalone?: boolean;
}) {
  const { detail, loading, failed, retry } = useGenreDetail(genre.slug);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const onCloseRef = useRef(onClose);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  const genreTone = tone(genre);
  const [sheetSeed, setSheetSeed] = useState<SheetSeed | null>(null);
  const rawAvg = detail?.genre.avgRating ?? genre.avgRating;
  const avg = rawAvg != null ? rawAvg.toFixed(1) : null;

  // Keep standalone <dialog> open across neighbor clicks instead of closing & reopening.
  useEffect(() => {
    if (standalone) {
      const dialog = dialogRef.current;
      if (!dialog) return;
      const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      if (!dialog.open) dialog.showModal();
      return () => {
        if (dialog.open) dialog.close();
        if (previous?.isConnected) previous.focus();
      };
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || document.querySelector("dialog.album-dialog[open]")) return;
      if (event.key === "Escape") {
        event.preventDefault();
        onCloseRef.current();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [standalone]);

  useEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
    titleRef.current?.focus({ preventScroll: true });
  }, [genre.slug]);

  const content = (
    <>
      <button type="button" className="icon-btn inspector-close" aria-label="Close genre inspector" onClick={onClose}>
        <X aria-hidden="true" />
      </button>
      <div ref={bodyRef} className="inspector-body">
        <div className="atlas-inspector-hero" style={{ "--tone": genreTone } as CSSProperties}>
          <div className="atlas-cover-fan" aria-hidden="true">
            {genre.covers.slice(0, 2).map((cover, idx) => (
              <span key={cover.slug} className={`atlas-fan-sleeve fan-${idx}`}>
                <CoverArt album={cover} artists={[]} thumbWidth={192} />
              </span>
            ))}
            {genre.covers.length === 0 && (
              <span className="atlas-fan-swatch" />
            )}
          </div>
          <div className="inspector-heading">
            <span className="atlas-tone-pill">
              <span className="atlas-tone-dot" aria-hidden="true" />
              Genre
            </span>
            <h2 ref={titleRef} id="genre-inspector-title" className="inspector-title" tabIndex={-1}>{genre.name}</h2>
            <p className="inspector-facts num">
              <strong>{genre.albumCount.toLocaleString("en-US")}</strong> {genre.albumCount === 1 ? "album" : "albums"}
              {genre.reviewedCount > 0 && <> · {genre.reviewedCount} reviewed</>}
              {avg && <> · avg <strong>{avg}</strong>/100</>}
            </p>
          </div>
        </div>

        <Link href={genreHref(genre.slug)} className="btn-primary inspector-open">
          Open in crate
          <ArrowUpRight aria-hidden="true" />
        </Link>

        {loading && (
          <div className="inspector-section" role="status" aria-live="polite">
            <span className="sr-only">Loading genre details…</span>
            <span className="skeleton-line" />
            <span className="skeleton-line short" />
            <span className="skeleton-line" />
          </div>
        )}

        {failed && (
          <div className="inspector-section inspector-error-box" role="alert">
            <p className="inspector-error">Couldn’t load genre details right now.</p>
            <button type="button" className="btn-secondary atlas-retry-btn" onClick={retry}>
              <RotateCw aria-hidden="true" />
              <span>Retry</span>
            </button>
          </div>
        )}

        {detail && detail.albums.length > 0 && (
          <section className="inspector-section" aria-labelledby="genre-albums-label">
            <h3 id="genre-albums-label" className="section-label">Standout records</h3>
            <ul className="atlas-album-list">
              {detail.albums.slice(0, 12).map((album) => {
                const score = formatRating(album.rating);
                return (
                  <li key={album.id}>
                    <button
                      type="button"
                      className="atlas-album-row"
                      onClick={() => setSheetSeed({
                        id: album.id,
                        slug: album.slug,
                        title: album.title,
                        status: album.status,
                        rating: album.rating,
                        releaseYear: album.releaseYear,
                        coverPath: album.coverPath,
                        coverUrl: album.coverUrl,
                        artists: album.artistNames.map((name, i) => ({ id: `${album.id}-${i}`, slug: "", name })),
                      })}
                    >
                      <span className="atlas-mini-cover">
                        <CoverArt album={album} artists={album.artistNames.map((name) => ({ name }))} thumbWidth={96} />
                      </span>
                      <span className="atlas-album-copy">
                        <strong className="atlas-album-title">{album.title}</strong>
                        <small className="atlas-album-sub">
                          {album.artistNames.join(", ") || "Various Artists"}
                          {album.releaseYear ? ` · ${album.releaseYear}` : ""}
                        </small>
                      </span>
                      <span
                        className={`atlas-album-badge num ${album.status === "listen_to" ? "is-queued" : ""}`}
                        aria-label={score ? `Rated ${score} out of 100` : album.status === "listen_to" ? "In listening queue" : "Unrated"}
                      >
                        {score ? `${score}` : album.status === "listen_to" ? "Queue" : "—"}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>
        )}

        {detail && detail.relatedGenres.length > 0 && (
          <section className="inspector-section" aria-labelledby="genre-neighbors-label">
            <h3 id="genre-neighbors-label" className="section-label">Closest genres</h3>
            <div className="atlas-chip-cloud">
              {detail.relatedGenres.map((rel) => (
                <button
                  key={rel.id}
                  type="button"
                  className="atlas-neighbor-chip"
                  style={{ "--tone": tone(rel) } as CSSProperties}
                  onClick={() => onSelectGenre(rel.id)}
                  title={plural(rel.shared, "shared album")}
                >
                  <span className="atlas-tone-dot" aria-hidden="true" />
                  <span>{rel.name}</span>
                  <span className="num atlas-neighbor-pct">{rel.shared} shared</span>
                </button>
              ))}
            </div>
          </section>
        )}

        {detail && detail.artists.length > 0 && (
          <section className="inspector-section" aria-labelledby="genre-artists-label">
            <h3 id="genre-artists-label" className="section-label">Key artists</h3>
            <ul className="atlas-artist-pills">
              {detail.artists.map((artist) => {
                const src = portraitSrc(artist, 96);
                return (
                  <li key={artist.id}>
                    <Link href={`/artists?artist=${encodeURIComponent(artist.slug)}`} className="atlas-artist-link">
                      <span className="atlas-mini-avatar">
                        {src ? (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img className="portrait-img" src={src} alt="" loading="lazy" decoding="async" />
                        ) : (
                          <span className="portrait-fallback" style={{ "--hue": albumHue(artist.slug) } as CSSProperties}>
                            {initials(artist.name)}
                          </span>
                        )}
                      </span>
                      <span className="atlas-artist-link-name">{artist.name}</span>
                      <span className="num atlas-artist-link-count">{plural(artist.albumCount, "album")}</span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          </section>
        )}
      </div>
    </>
  );

  if (!standalone) {
    return (
      <>
        <aside className="inspector atlas-inspector" aria-labelledby="genre-inspector-title">
          {content}
        </aside>
        <AlbumSheetHost seed={sheetSeed} onClose={() => setSheetSeed(null)} />
      </>
    );
  }
  return (
    <>
      <dialog
        ref={dialogRef}
        className="atlas-drawer-dialog"
        aria-labelledby="genre-inspector-title"
        onCancel={(event) => {
          event.preventDefault();
          onClose();
        }}
        onClick={(event) => {
          if (event.target === event.currentTarget) onClose();
        }}
      >
        <div className="atlas-drawer-sheet">{content}</div>
      </dialog>
      <AlbumSheetHost seed={sheetSeed} onClose={() => setSheetSeed(null)} />
    </>
  );
}

export function GenresIndex({
  atlas,
  initialSlug = null,
  initialView = "atlas",
}: {
  atlas: CompactGenresAtlas;
  initialSlug?: string | null;
  initialView?: View;
}) {
  const { sprite } = atlas;
  const theme = useTheme();
  const compact = useCompactViewport();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const atlasBarRef = useRef<HTMLDivElement>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const engineRef = useRef<AtlasCanvasEngine | null>(null);
  const tooltipRef = useRef<AtlasTooltipHandle>(null);

  const genres = useMemo<IndexedGenre[]>(
    () => atlas.genres.map((g) => ({ ...g, searchKey: normalizeName(g.name) })),
    [atlas.genres],
  );

  const initialMatch = useMemo(
    () => (initialSlug ? genres.find((g) => g.slug === initialSlug)?.id ?? null : null),
    [genres, initialSlug],
  );
  const [prevInitialSlug, setPrevInitialSlug] = useState<string | null>(initialSlug);
  const [view, setView] = useState<View>(initialView);
  const [query, setQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [activeOption, setActiveOption] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(initialMatch);
  const [viewportLost, setViewportLost] = useState(false);
  const [page, setPage] = useState(1);
  const [barInset, setBarInset] = useState(72);

  if (prevInitialSlug !== initialSlug) {
    setPrevInitialSlug(initialSlug);
    setSelectedId(initialMatch);
  }

  const deferred = useDeferredValue(query);
  const needle = normalizeName(deferred);
  const liveNeedle = normalizeName(query);

  const byId = useMemo(() => new Map(genres.map((g) => [g.id, g])), [genres]);
  const ranked = useMemo(
    () => [...genres].sort((a, b) => b.albumCount - a.albumCount || a.name.localeCompare(b.name)),
    [genres],
  );
  const matched = useMemo(
    () => (needle ? ranked.filter((g) => g.searchKey.includes(needle)) : ranked),
    [ranked, needle],
  );
  const liveMatches = useMemo(
    () => (liveNeedle ? ranked.filter((g) => g.searchKey.includes(liveNeedle)) : []),
    [ranked, liveNeedle],
  );
  const most = ranked[0]?.albumCount ?? 1;

  const canvasNodes = useMemo<AtlasNodeInput[]>(() => genres.map((genre) => ({
    id: genre.id,
    slug: genre.slug,
    label: genre.name,
    subtitle: plural(genre.albumCount, "album"),
    count: genre.albumCount,
    weight: genre.albumCount,
    tone: tone(genre),
    hue: albumHue(genre.slug),
    initials: initials(genre.name),
    imageUrl: coverSrc(genre.covers[0], 192),
    spriteIndex: genre.spriteIndex,
    x: genre.x,
    y: genre.y,
  })), [genres]);

  const canvasEdges = useMemo<AtlasEdgeInput[]>(() => {
    const out: AtlasEdgeInput[] = [];
    for (const [sIdx, tIdx, similarity, shared] of atlas.edges) {
      const source = genres[sIdx]?.id;
      const target = genres[tIdx]?.id;
      if (source && target) out.push({ source, target, similarity, shared });
    }
    return out;
  }, [atlas.edges, genres]);

  const selectedIdRef = useRef<string | null>(selectedId);
  useEffect(() => {
    selectedIdRef.current = selectedId;
    if (!selectedId) engineRef.current?.select(null, false);
  }, [selectedId]);

  const activeMatchSet = useMemo<ReadonlySet<string> | null>(
    () => (needle ? new Set(matched.map((g) => g.id)) : null),
    [needle, matched],
  );
  const activeMatchRef = useRef<ReadonlySet<string> | null>(activeMatchSet);
  useEffect(() => {
    activeMatchRef.current = activeMatchSet;
    if (view === "atlas") engineRef.current?.setMatches(activeMatchSet);
  }, [view, activeMatchSet]);

  useEffect(() => {
    if (view !== "atlas") return;
    const bar = atlasBarRef.current;
    if (!bar || typeof ResizeObserver === "undefined") return;
    const update = () => {
      const inset = Math.ceil(bar.getBoundingClientRect().height) + 24;
      setBarInset(inset);
      engineRef.current?.setTopInset(inset);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(bar);
    return () => observer.disconnect();
  }, [view]);

  useEffect(() => {
    if (view !== "atlas" || !canvasRef.current) return;
    const tooltip = tooltipRef.current;
    const instance = new AtlasCanvasEngine(canvasRef.current, "genre", {
      onHover: (hover) => tooltip?.setHover(hover),
      onSelect: setSelectedId,
      onViewportLost: setViewportLost,
    });
    engineRef.current = instance;
    instance.setTopInset(atlasBarRef.current ? Math.ceil(atlasBarRef.current.getBoundingClientRect().height) + 24 : 72);
    instance.setData(canvasNodes, canvasEdges, sprite);
    instance.setMatches(activeMatchRef.current);
    if (selectedIdRef.current) {
      instance.flyTo(selectedIdRef.current);
    }
    return () => {
      instance.destroy();
      engineRef.current = null;
      tooltip?.setHover(null);
      setViewportLost(false);
    };
  }, [view, canvasNodes, canvasEdges, sprite]);

  useEffect(() => {
    engineRef.current?.invalidateTheme();
  }, [theme]);

  const selectGenre = useCallback((id: string | null, fly = true) => {
    setSelectedId(id);
    setSearchOpen(false);
    if (view === "atlas") {
      if (id && fly) engineRef.current?.flyTo(id);
      else engineRef.current?.select(id, false);
      if (!id) canvasRef.current?.focus({ preventScroll: true });
    }
  }, [view]);

  const resolveTooltip = useCallback((id: string) => {
    const genre = byId.get(id);
    if (!genre) return null;
    return {
      title: genre.name,
      subtitle: `${plural(genre.albumCount, "album")}${genre.avgRating != null ? ` · avg ${genre.avgRating.toFixed(1)}` : ""}`,
    };
  }, [byId]);

  const selectedGenre = selectedId ? byId.get(selectedId) ?? null : null;
  const searchResults = liveNeedle ? liveMatches.slice(0, 10) : [];
  const safeActiveOption = searchResults.length ? Math.min(activeOption, searchResults.length - 1) : 0;
  const showDropdown = view === "atlas" && searchOpen && Boolean(liveNeedle);
  const hasListbox = showDropdown && searchResults.length > 0;

  const totalPages = Math.max(1, Math.ceil(matched.length / LIST_PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const startIdx = (safePage - 1) * LIST_PAGE_SIZE;
  const displayed = matched.slice(startIdx, startIdx + LIST_PAGE_SIZE);
  const rangeStart = matched.length ? startIdx + 1 : 0;
  const rangeEnd = startIdx + displayed.length;

  const goToPage = useCallback((next: number) => {
    setPage(next);
    const target = toolbarRef.current;
    if (target) {
      const top = target.getBoundingClientRect().top + window.scrollY - 84;
      window.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
    }
  }, []);

  if (view === "atlas") {
    return (
      <div className="atlas-page" style={{ "--graph-top-offset": `${barInset}px` } as CSSProperties}>
        <h1 className="sr-only">Genre constellation</h1>

        <div ref={atlasBarRef} className="atlas-bar">
          <div className="atlas-bar-group">
            <ViewToggle
              value={view}
              options={views}
              onChange={(next) => {
                setView(next);
                setSearchOpen(false);
                setPage(1);
              }}
            />
          </div>

          <div
            className="atlas-search"
            onBlur={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget)) setSearchOpen(false);
            }}
          >
            <Search className="search-icon" aria-hidden="true" />
            <input
              type="search"
              className="search-input atlas-search-input"
              placeholder={`Search ${genres.length.toLocaleString("en-US")} genres…`}
              aria-label="Search genres"
              role="combobox"
              aria-expanded={hasListbox}
              aria-controls={hasListbox ? "genre-atlas-results" : undefined}
              aria-autocomplete="list"
              aria-activedescendant={hasListbox && searchResults[safeActiveOption] ? `genre-opt-${searchResults[safeActiveOption].id}` : undefined}
              value={query}
              autoComplete="off"
              spellCheck={false}
              onFocus={() => setSearchOpen(true)}
              onChange={(event) => {
                setQuery(event.target.value);
                setSearchOpen(true);
                setActiveOption(0);
              }}
              onKeyDown={(event) => {
                if (event.key === "ArrowDown") {
                  event.preventDefault();
                  setSearchOpen(true);
                  const next = Math.max(0, Math.min(safeActiveOption + 1, searchResults.length - 1));
                  setActiveOption(next);
                  const target = searchResults[next];
                  if (target) document.getElementById(`genre-opt-${target.id}`)?.scrollIntoView({ block: "nearest" });
                } else if (event.key === "ArrowUp") {
                  event.preventDefault();
                  const next = Math.max(0, safeActiveOption - 1);
                  setActiveOption(next);
                  const target = searchResults[next];
                  if (target) document.getElementById(`genre-opt-${target.id}`)?.scrollIntoView({ block: "nearest" });
                } else if (event.key === "Enter" && hasListbox && searchResults[safeActiveOption]) {
                  event.preventDefault();
                  selectGenre(searchResults[safeActiveOption].id, true);
                } else if (event.key === "Escape") {
                  if (showDropdown) {
                    event.preventDefault();
                    event.stopPropagation();
                    setSearchOpen(false);
                  } else if (query) {
                    event.preventDefault();
                    event.stopPropagation();
                    setQuery("");
                  }
                }
              }}
            />
            {query && (
              <button type="button" className="search-clear" aria-label="Clear genre search" onClick={() => setQuery("")}>
                <X aria-hidden="true" />
              </button>
            )}
            {showDropdown && (
              <div className="vibe-pop">
                {searchResults.length === 0 ? (
                  <p className="vibe-status">No genres match “{query.trim()}”.</p>
                ) : (
                  <>
                    <p className="vibe-status">
                      {plural(liveMatches.length, "genre")} · press Enter to fly there
                    </p>
                    <ul id="genre-atlas-results" role="listbox" aria-label="Matching genres" className="vibe-list">
                      {searchResults.map((genre, index) => (
                        <li
                          key={genre.id}
                          id={`genre-opt-${genre.id}`}
                          role="option"
                          aria-selected={index === safeActiveOption}
                          className="atlas-search-option"
                          style={{ "--tone": tone(genre) } as CSSProperties}
                          onPointerDown={(e) => e.preventDefault()}
                          onPointerEnter={() => setActiveOption(index)}
                          onClick={() => selectGenre(genre.id, true)}
                        >
                          <span className="atlas-tone-dot" aria-hidden="true" />
                          <span className="atlas-search-option-name">{genre.name}</span>
                          <span className="num atlas-search-option-meta">{plural(genre.albumCount, "album")}</span>
                        </li>
                      ))}
                    </ul>
                  </>
                )}
              </div>
            )}
          </div>

          <div className="atlas-meta-pill num" aria-label="Catalog genre count">
            <span>{genres.length.toLocaleString("en-US")}</span> genres
          </div>
        </div>

        <div className="graph-stage" data-inspecting={selectedGenre ? "" : undefined}>
          <canvas
            ref={canvasRef}
            className="graph-canvas"
            tabIndex={0}
            aria-label={`Interactive constellation of ${genres.length} genres linked by shared albums. Drag to pan, scroll or pinch to zoom, tap a genre to inspect.`}
          />

          {!genres.length && (
            <div className="graph-status" role="status">No genres logged yet.</div>
          )}

          {genres.length > 0 && Boolean(needle) && (
            <div className={`graph-status ${matched.length === 0 ? "is-empty" : ""}`} role="status" aria-live="polite">
              <span>
                {matched.length === 0
                  ? `No genres match “${deferred.trim()}”`
                  : `${plural(matched.length, "matching genre")}`}
              </span>
              <button type="button" className="atlas-status-action" onClick={() => setQuery("")}>
                Clear
              </button>
            </div>
          )}

          <AtlasHoverTooltip
            ref={tooltipRef}
            selectedId={selectedId}
            topInset={barInset}
            resolve={resolveTooltip}
          />

          {viewportLost && (
            <button
              type="button"
              className="graph-lost-pill"
              onClick={() => engineRef.current?.fit(true)}
              title="No genres in view — recenter now (auto-recenters after 5s idle)"
            >
              <LocateFixed aria-hidden="true" />
              <span>Back to map</span>
            </button>
          )}

          <div className="atlas-caption">
            <strong>Genre Constellation</strong>
            <span className="dot" aria-hidden="true">·</span>
            <span>Linked by shared albums · Tap to inspect</span>
          </div>

          <div className="graph-controls-br">
            <div className="graph-zoom" role="group" aria-label="Zoom controls">
              <button type="button" className="icon-btn" aria-label="Zoom in" title="Zoom in (+)" onClick={() => engineRef.current?.zoomBy(1.3)}>
                <Plus aria-hidden="true" />
              </button>
              <button type="button" className="icon-btn" aria-label="Zoom out" title="Zoom out (−)" onClick={() => engineRef.current?.zoomBy(1 / 1.3)}>
                <Minus aria-hidden="true" />
              </button>
              <button type="button" className="icon-btn" aria-label="Fit entire map" title="Fit map (0)" onClick={() => engineRef.current?.fit(true)}>
                <Maximize aria-hidden="true" />
              </button>
            </div>
          </div>

          {selectedGenre && (
            <GenreInspector
              genre={selectedGenre}
              onSelectGenre={(id) => selectGenre(id, true)}
              onClose={() => selectGenre(null, false)}
            />
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="index-page">
      <header className="catalog-intro">
        <h1 className="catalog-title">Genres</h1>
        <p className="catalog-lede">
          <span className="num">{genres.length.toLocaleString("en-US")}</span> genres
          {ranked[0] && (
            <>
              <span className="dot" aria-hidden="true">·</span>
              most logged: <span className="num">{ranked[0].name}</span>
            </>
          )}
        </p>
      </header>

      <div ref={toolbarRef} className="index-toolbar atlas-sticky-toolbar">
        <div className="search-box" role="search">
          <Search className="search-icon" aria-hidden="true" />
          <input
            type="search"
            className="search-input"
            value={query}
            placeholder="Search genres…"
            aria-label="Search genres"
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => {
              setQuery(event.target.value);
              setPage(1);
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape" && query) {
                event.preventDefault();
                setQuery("");
                setPage(1);
              }
            }}
          />
          {query && (
            <button
              type="button"
              className="search-clear"
              aria-label="Clear search"
              onClick={() => {
                setQuery("");
                setPage(1);
              }}
            >
              <X aria-hidden="true" />
            </button>
          )}
        </div>
        <div className="toolbar-actions">
          <ViewToggle
            value={view}
            options={views}
            onChange={(next) => {
              setView(next);
              setPage(1);
            }}
          />
        </div>
      </div>

      <p className="index-hint" aria-live="polite">
        {needle
          ? `${plural(matched.length, "match")} for “${deferred.trim()}”`
          : "Ranked by albums tagged. Select any genre to inspect standout records and neighbors."}
      </p>

      {!matched.length ? (
        <IndexEmpty
          query={deferred}
          emptyTitle="No genres logged yet"
          emptyNote="Published albums with genre tags will appear here."
          onClear={needle ? () => { setQuery(""); setPage(1); } : undefined}
        />
      ) : (
        <>
          <ul className="index-list genre-list atlas-genre-list">
            <li className="index-list-head" aria-hidden="true">
              <span />
              <span>Genre</span>
              {!compact && <span className="atlas-list-covers-col">Records</span>}
              <span>Avg</span>
              <span>Albums</span>
            </li>
            {displayed.map((genre) => {
              const avg = genre.avgRating != null ? genre.avgRating.toFixed(1) : null;
              const rowLabel = [
                genre.name,
                plural(genre.albumCount, "album"),
                avg ? `average rating ${avg} out of 100` : "unrated",
              ].join(", ");
              return (
                <li key={genre.id}>
                  <button
                    type="button"
                    className="index-row atlas-row-btn"
                    style={{ "--tone": tone(genre) } as CSSProperties}
                    aria-label={rowLabel}
                    onClick={() => setSelectedId(genre.id)}
                  >
                    <span className="genre-swatch" aria-hidden="true" />
                    <span className="index-row-name" aria-hidden="true">{genre.name}</span>
                    {!compact && (
                      <span className="atlas-row-covers" aria-hidden="true">
                        {genre.covers.slice(0, 2).map((cover) => (
                          <span key={cover.slug} className="atlas-row-thumb">
                            <CoverArt album={cover} artists={[]} thumbWidth={96} />
                          </span>
                        ))}
                      </span>
                    )}
                    <span className="index-row-meta num" aria-hidden="true">{avg ?? "—"}</span>
                    <span className="index-row-count num" aria-hidden="true">
                      <span className="genre-meter inline-meter">
                        <span style={{ width: `${Math.max(4, (genre.albumCount / most) * 100)}%` }} />
                      </span>
                      {genre.albumCount}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
          <AtlasPagination
            page={safePage}
            totalPages={totalPages}
            start={rangeStart}
            end={rangeEnd}
            total={matched.length}
            noun="genre"
            onPage={goToPage}
          />
        </>
      )}

      {selectedGenre && (
        <GenreInspector
          genre={selectedGenre}
          standalone
          onSelectGenre={(id) => setSelectedId(id)}
          onClose={() => setSelectedId(null)}
        />
      )}
    </div>
  );
}
