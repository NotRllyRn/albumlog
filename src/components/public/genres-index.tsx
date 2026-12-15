"use client";

import { ArrowUpRight, List, LocateFixed, Maximize, Minus, Orbit, Plus, Search, X } from "lucide-react";
import Link from "next/link";
import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";

import { AtlasCanvasEngine, type AtlasHover, type AtlasNodeInput } from "@/components/public/atlas-canvas";
import { albumHue, CoverArt } from "@/components/public/cover-art";
import { IndexEmpty, normalizeName, plural, ViewToggle } from "@/components/public/discovery-index";
import { useTheme } from "@/components/public/theme";
import type { AtlasGenre, PublicGenreDetail, PublicGenresAtlas } from "@/components/public/types";
import { formatRating } from "@/lib/catalog-filters";
import { mediaUrl } from "@/lib/media-path";

type View = "atlas" | "list";

const views = [
  { value: "atlas" as const, label: "Constellation", icon: <Orbit aria-hidden="true" /> },
  { value: "list" as const, label: "List", icon: <List aria-hidden="true" /> },
];

// Warm editorial inks: vermilion, amber, teal, ochre, olive, plum, slate, rust.
const tones = ["#b8482f", "#b0741c", "#2a7a6e", "#9e7a2a", "#667a3a", "#7d4a68", "#4f6478", "#a35a3c"];

export function tone(genre: Pick<AtlasGenre, "slug" | "colorToken">) {
  return genre.colorToken && /^#[\da-f]{6}$/i.test(genre.colorToken)
    ? genre.colorToken
    : tones[albumHue(genre.slug) % tones.length];
}

export function genreHref(slug: string) {
  return `/?genre=${encodeURIComponent(slug)}`;
}

function coverSrc(cover: { coverPath: string | null; coverUrl: string | null } | undefined) {
  if (!cover) return null;
  return mediaUrl(cover.coverPath) ?? (cover.coverUrl?.startsWith("https://") ? cover.coverUrl : null);
}

function portraitSrc(artist: { imagePath: string | null; imageUrl: string | null }) {
  return mediaUrl(artist.imagePath) ?? (artist.imageUrl?.startsWith("https://") ? artist.imageUrl : null);
}

function initials(name: string) {
  const words = name.replace(/^the\s+/i, "").split(/\s+/).filter(Boolean);
  return (words.length > 1 ? words[0][0] + words[1][0] : (words[0] ?? "?").slice(0, 2)).toUpperCase();
}

function useGenreDetail(slug: string | null) {
  const [state, setState] = useState<{ slug: string; data: PublicGenreDetail | null; failed: boolean } | null>(null);
  useEffect(() => {
    if (!slug) return;
    const abort = new AbortController();
    fetch(`/api/genres/${encodeURIComponent(slug)}`, { signal: abort.signal })
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(String(res.status)))))
      .then((data: PublicGenreDetail) => {
        if (!abort.signal.aborted) setState({ slug, data, failed: false });
      })
      .catch(() => {
        if (!abort.signal.aborted) setState({ slug, data: null, failed: true });
      });
    return () => abort.abort();
  }, [slug]);
  if (!slug || state?.slug !== slug) return { detail: null, loading: Boolean(slug), failed: false };
  return { detail: state.data, loading: false, failed: state.failed };
}

function GenreInspector({
  genre,
  onSelectGenre,
  onClose,
  standalone = false,
}: {
  genre: AtlasGenre;
  onSelectGenre: (id: string) => void;
  onClose: () => void;
  standalone?: boolean;
}) {
  const { detail, loading, failed } = useGenreDetail(genre.slug);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const genreTone = tone(genre);
  const rawAvg = detail?.genre.avgRating ?? genre.avgRating;
  const avg = rawAvg != null ? rawAvg.toFixed(1) : null;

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
      if (event.defaultPrevented) return;
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [standalone, onClose]);

  const content = (
    <>
      <div className="sheet-grip" aria-hidden="true" />
      <button type="button" className="icon-btn inspector-close" aria-label="Close genre inspector" onClick={onClose}>
        <X aria-hidden="true" />
      </button>
      <div className="inspector-body">
        <div className="atlas-inspector-hero" style={{ "--tone": genreTone } as CSSProperties}>
          <div className="atlas-cover-fan" aria-hidden="true">
            {genre.covers.slice(0, 3).map((cover, idx) => (
              <span key={cover.slug} className={`atlas-fan-sleeve fan-${idx}`}>
                <CoverArt album={{ slug: cover.slug, title: cover.title, coverPath: cover.coverPath, coverUrl: cover.coverUrl }} artists={[]} eager />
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
            <h2 id="genre-inspector-title" className="inspector-title">{genre.name}</h2>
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
          <div className="inspector-section">
            <span className="skeleton-line" />
            <span className="skeleton-line short" />
            <span className="skeleton-line" />
          </div>
        )}

        {failed && (
          <div className="inspector-section">
            <p className="inspector-error" role="alert">Couldn’t load genre details right now.</p>
          </div>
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
                  title={`${plural(rel.shared, "shared album")}`}
                >
                  <span className="atlas-tone-dot" aria-hidden="true" />
                  <span>{rel.name}</span>
                  <span className="num atlas-neighbor-pct">{rel.shared}</span>
                </button>
              ))}
            </div>
          </section>
        )}

        {detail && detail.albums.length > 0 && (
          <section className="inspector-section" aria-labelledby="genre-albums-label">
            <h3 id="genre-albums-label" className="section-label">Standout records</h3>
            <ul className="atlas-album-list">
              {detail.albums.slice(0, 12).map((album) => {
                const score = formatRating(album.rating);
                return (
                  <li key={album.id}>
                    <Link href={`/?album=${encodeURIComponent(album.slug)}`} className="atlas-album-row">
                      <span className="atlas-mini-cover">
                        <CoverArt album={album} artists={album.artistNames.map((name) => ({ name }))} />
                      </span>
                      <span className="atlas-album-copy">
                        <strong className="atlas-album-title">{album.title}</strong>
                        <small className="atlas-album-sub">
                          {album.artistNames.join(", ") || "Various Artists"}
                          {album.releaseYear ? ` · ${album.releaseYear}` : ""}
                        </small>
                      </span>
                      <span className={`atlas-album-badge num ${album.status === "listen_to" ? "is-queued" : ""}`}>
                        {score ? `${score}` : album.status === "listen_to" ? "Queue" : "—"}
                      </span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          </section>
        )}

        {detail && detail.artists.length > 0 && (
          <section className="inspector-section" aria-labelledby="genre-artists-label">
            <h3 id="genre-artists-label" className="section-label">Key artists</h3>
            <ul className="atlas-artist-pills">
              {detail.artists.map((artist) => {
                const src = portraitSrc(artist);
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
                      <span className="num atlas-artist-link-count">{artist.albumCount}</span>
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
      <aside className="inspector atlas-inspector" aria-labelledby="genre-inspector-title">
        {content}
      </aside>
    );
  }
  return (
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
  );
}

export function GenresIndex({
  atlas,
  initialSlug = null,
}: {
  atlas: PublicGenresAtlas;
  initialSlug?: string | null;
}) {
  const { genres, edges, sprite } = atlas;
  const theme = useTheme();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const engineRef = useRef<AtlasCanvasEngine | null>(null);

  const initialMatch = useMemo(
    () => (initialSlug ? genres.find((g) => g.slug === initialSlug)?.id ?? null : null),
    [genres, initialSlug],
  );
  const [prevInitialSlug, setPrevInitialSlug] = useState<string | null>(initialSlug);
  const [view, setView] = useState<View>("atlas");
  const [query, setQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [activeOption, setActiveOption] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(initialMatch);
  if (prevInitialSlug !== initialSlug) {
    setPrevInitialSlug(initialSlug);
    setSelectedId(initialMatch);
  }
  const [hover, setHover] = useState<AtlasHover>(null);
  const [viewportLost, setViewportLost] = useState(false);

  const deferred = useDeferredValue(query);
  const needle = normalizeName(deferred);

  const byId = useMemo(() => new Map(genres.map((g) => [g.id, g])), [genres]);
  const ranked = useMemo(
    () => [...genres].sort((a, b) => b.albumCount - a.albumCount || a.name.localeCompare(b.name)),
    [genres],
  );
  const matched = useMemo(
    () => (needle ? ranked.filter(({ name }) => normalizeName(name).includes(needle)) : ranked),
    [ranked, needle],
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
    imageUrl: coverSrc(genre.covers[0]),
    spriteIndex: genre.spriteIndex,
    x: genre.x,
    y: genre.y,
  })), [genres]);

  const selectedIdRef = useRef<string | null>(selectedId);
  useEffect(() => {
    selectedIdRef.current = selectedId;
    if (!selectedId) engineRef.current?.select(null, false);
  }, [selectedId]);

  useEffect(() => {
    if (view !== "atlas" || !canvasRef.current) return;
    const instance = new AtlasCanvasEngine(canvasRef.current, "genre", {
      onHover: setHover,
      onSelect: setSelectedId,
      onViewportLost: setViewportLost,
    });
    engineRef.current = instance;
    instance.setData(canvasNodes, edges, sprite);
    if (selectedIdRef.current) {
      instance.flyTo(selectedIdRef.current);
    }
    return () => {
      instance.destroy();
      engineRef.current = null;
      setHover(null);
      setViewportLost(false);
    };
  }, [view, canvasNodes, edges, sprite]);

  useEffect(() => {
    engineRef.current?.invalidateTheme();
  }, [theme]);

  useEffect(() => {
    if (view !== "atlas") return;
    engineRef.current?.setMatches(needle ? new Set(matched.map((g) => g.id)) : new Set());
  }, [view, needle, matched]);

  const selectGenre = useCallback((id: string | null, fly = true) => {
    setSelectedId(id);
    setSearchOpen(false);
    if (id && fly) engineRef.current?.flyTo(id);
    else engineRef.current?.select(id, false);
  }, []);

  const selectedGenre = selectedId ? byId.get(selectedId) ?? null : null;
  const hoveredGenre = hover && hover.id !== selectedId ? byId.get(hover.id) ?? null : null;
  const searchResults = needle ? matched.slice(0, 10) : [];
  const showDropdown = view === "atlas" && searchOpen && Boolean(needle);
  const hasListbox = showDropdown && searchResults.length > 0;

  if (view === "atlas") {
    return (
      <div className="atlas-page">
        <h1 className="sr-only">Genre constellation</h1>

        <div className="atlas-bar">
          <div className="atlas-bar-group">
            <ViewToggle value={view} options={views} onChange={(next) => { setView(next); setSearchOpen(false); }} />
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
              aria-activedescendant={hasListbox && searchResults[activeOption] ? `genre-opt-${searchResults[activeOption].id}` : undefined}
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
                  const next = Math.max(0, Math.min(activeOption + 1, searchResults.length - 1));
                  setActiveOption(next);
                  const target = searchResults[next];
                  if (target) document.getElementById(`genre-opt-${target.id}`)?.scrollIntoView({ block: "nearest" });
                } else if (event.key === "ArrowUp") {
                  event.preventDefault();
                  const next = Math.max(0, activeOption - 1);
                  setActiveOption(next);
                  const target = searchResults[next];
                  if (target) document.getElementById(`genre-opt-${target.id}`)?.scrollIntoView({ block: "nearest" });
                } else if (event.key === "Enter" && hasListbox && searchResults[activeOption]) {
                  event.preventDefault();
                  selectGenre(searchResults[activeOption].id, true);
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
                  <p className="vibe-status">No genres match “{deferred.trim()}”.</p>
                ) : (
                  <>
                    <p className="vibe-status">
                      {plural(matched.length, "genre")} · press Enter to fly there
                    </p>
                    <ul id="genre-atlas-results" role="listbox" aria-label="Matching genres" className="vibe-list">
                      {searchResults.map((genre, index) => (
                        <li
                          key={genre.id}
                          id={`genre-opt-${genre.id}`}
                          role="option"
                          aria-selected={index === activeOption}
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
            <span className="dot" aria-hidden="true">·</span>
            <span>{edges.length.toLocaleString("en-US")}</span> links
          </div>
        </div>

        <div className="graph-stage" data-inspecting={selectedGenre ? "" : undefined}>
          <canvas
            ref={canvasRef}
            className="graph-canvas"
            tabIndex={0}
            aria-label={`Interactive constellation of ${genres.length} genres positioned by album co-occurrence. Drag to pan, scroll or pinch to zoom, click a genre to inspect.`}
          />

          {!genres.length && (
            <div className="graph-status" role="status">No genres logged yet.</div>
          )}

          {hover && hoveredGenre && (
            <div className="graph-tooltip" style={{ left: hover.x, top: hover.y }} aria-hidden="true">
              <strong>{hoveredGenre.name}</strong>
              <span>
                {plural(hoveredGenre.albumCount, "album")}
                {hoveredGenre.avgRating != null ? ` · avg ${hoveredGenre.avgRating.toFixed(1)}` : ""}
              </span>
            </div>
          )}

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
            Positioned by shared albums · covers by popularity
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

      <div className="index-toolbar atlas-sticky-toolbar">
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
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && query) {
                event.preventDefault();
                setQuery("");
              }
            }}
          />
          {query && (
            <button type="button" className="search-clear" aria-label="Clear search" onClick={() => setQuery("")}>
              <X aria-hidden="true" />
            </button>
          )}
        </div>
        <div className="toolbar-actions">
          <ViewToggle value={view} options={views} onChange={setView} />
        </div>
      </div>

      <p className="index-hint" aria-live="polite">
        {needle
          ? `${plural(matched.length, "match")} for “${deferred.trim()}”`
          : "Ranked by albums tagged. Click any genre to inspect its standout records and neighbors."}
      </p>

      {!matched.length ? (
        <IndexEmpty query={deferred.trim()} onClear={() => setQuery("")} />
      ) : (
        <ul className="index-list genre-list atlas-genre-list">
          <li className="index-list-head" aria-hidden="true">
            <span />
            <span>Genre</span>
            <span className="atlas-list-covers-col">Records</span>
            <span>Avg</span>
            <span>Albums</span>
          </li>
          {matched.map((genre) => {
            const avg = genre.avgRating != null ? genre.avgRating.toFixed(1) : null;
            return (
              <li key={genre.id}>
                <button
                  type="button"
                  className="index-row atlas-row-btn"
                  style={{ "--tone": tone(genre) } as CSSProperties}
                  onClick={() => setSelectedId(genre.id)}
                >
                  <span className="genre-swatch" aria-hidden="true" />
                  <span className="index-row-name">{genre.name}</span>
                  <span className="atlas-row-covers" aria-hidden="true">
                    {genre.covers.slice(0, 3).map((cover) => (
                      <span key={cover.slug} className="atlas-row-thumb">
                        <CoverArt album={cover} artists={[]} />
                      </span>
                    ))}
                  </span>
                  <span className="index-row-meta num">{avg ? `${avg}` : "—"}</span>
                  <span className="index-row-count num">
                    <span className="genre-meter inline-meter" aria-hidden="true">
                      <span style={{ width: `${Math.max(4, (genre.albumCount / most) * 100)}%` }} />
                    </span>
                    {genre.albumCount}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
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
