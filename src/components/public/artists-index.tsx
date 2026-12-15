"use client";

import { ArrowUpRight, LayoutGrid, List, LocateFixed, Maximize, Minus, Orbit, Plus, Search, X } from "lucide-react";
import Link from "next/link";
import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";

import { AtlasCanvasEngine, type AtlasHover, type AtlasNodeInput } from "@/components/public/atlas-canvas";
import { albumHue, CoverArt } from "@/components/public/cover-art";
import { IndexEmpty, normalizeName, plural, ViewToggle } from "@/components/public/discovery-index";
import { tone } from "@/components/public/genres-index";
import { useTheme } from "@/components/public/theme";
import type { AtlasArtist, PublicArtistDetail, PublicArtistsAtlas } from "@/components/public/types";
import { formatRating } from "@/lib/catalog-filters";
import { mediaUrl } from "@/lib/media-path";

type View = "wall" | "map" | "list";
type SortBy = "albums" | "rating" | "recent" | "name";

const views = [
  { value: "wall" as const, label: "Shelf", icon: <LayoutGrid aria-hidden="true" /> },
  { value: "map" as const, label: "Sonic Map", icon: <Orbit aria-hidden="true" /> },
  { value: "list" as const, label: "List", icon: <List aria-hidden="true" /> },
];

const PAGE_CHUNK = 72;

export function artistHref(slug: string) {
  return `/?artist=${encodeURIComponent(slug)}`;
}

function portraitSrc(artist: Pick<AtlasArtist, "imagePath" | "imageUrl">) {
  return mediaUrl(artist.imagePath) ?? (artist.imageUrl?.startsWith("https://") ? artist.imageUrl : null);
}

function initials(name: string) {
  const words = name.replace(/^the\s+/i, "").split(/\s+/).filter(Boolean);
  return (words.length > 1 ? words[0][0] + words[1][0] : (words[0] ?? "?").slice(0, 2)).toUpperCase();
}

function yearSpan(earliest: number | null, latest: number | null) {
  if (!earliest && !latest) return null;
  if (!earliest) return String(latest);
  if (!latest || earliest === latest) return String(earliest);
  return `${earliest}–${latest}`;
}

function Portrait({ artist }: { artist: Pick<AtlasArtist, "slug" | "name" | "imagePath" | "imageUrl"> }) {
  const src = portraitSrc(artist);
  const [failed, setFailed] = useState<string | null>(null);
  if (!src || failed === src) {
    return (
      <span className="portrait-fallback" style={{ "--hue": albumHue(artist.slug) } as CSSProperties} aria-hidden="true">
        {initials(artist.name)}
      </span>
    );
  }
  // eslint-disable-next-line @next/next/no-img-element
  return <img className="portrait-img" src={src} alt="" loading="lazy" decoding="async" draggable={false} onError={() => setFailed(src)} />;
}

function useArtistDetail(slug: string | null) {
  const [state, setState] = useState<{ slug: string; data: PublicArtistDetail | null; failed: boolean } | null>(null);
  useEffect(() => {
    if (!slug) return;
    const abort = new AbortController();
    fetch(`/api/artists/${encodeURIComponent(slug)}`, { signal: abort.signal })
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(String(res.status)))))
      .then((data: PublicArtistDetail) => {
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

function ArtistInspector({
  artist,
  onSelectArtist,
  onClose,
  standalone = false,
}: {
  artist: AtlasArtist;
  onSelectArtist: (id: string) => void;
  onClose: () => void;
  standalone?: boolean;
}) {
  const { detail, loading, failed } = useArtistDetail(artist.slug);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const rawAvg = detail?.artist.avgRating ?? artist.avgRating;
  const avg = rawAvg != null ? rawAvg.toFixed(1) : null;
  const span = yearSpan(detail?.artist.earliestYear ?? artist.earliestYear, detail?.artist.latestYear ?? artist.latestYear);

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
      <button type="button" className="icon-btn inspector-close" aria-label="Close artist dossier" onClick={onClose}>
        <X aria-hidden="true" />
      </button>
      <div className="inspector-body">
        <div className="atlas-inspector-hero">
          <div className="atlas-dossier-avatar">
            <Portrait artist={artist} />
          </div>
          <div className="inspector-heading">
            <span className="meta-badge">Artist</span>
            <h2 id="artist-inspector-title" className="inspector-title">{artist.name}</h2>
            <p className="inspector-facts num">
              <strong>{artist.albumCount.toLocaleString("en-US")}</strong> {artist.albumCount === 1 ? "release" : "releases"}
              {artist.reviewedCount > 0 && <> · {artist.reviewedCount} reviewed</>}
              {avg && <> · avg <strong>{avg}</strong>/100</>}
              {span && <> · {span}</>}
            </p>
          </div>
        </div>

        <Link href={artistHref(artist.slug)} className="btn-primary inspector-open">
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
            <p className="inspector-error" role="alert">Couldn’t load artist dossier right now.</p>
          </div>
        )}

        {detail && detail.genres.length > 0 && (
          <section className="inspector-section" aria-labelledby="artist-genres-label">
            <h3 id="artist-genres-label" className="section-label">Sounds &amp; genres</h3>
            <div className="atlas-chip-cloud">
              {detail.genres.map((g) => (
                <Link
                  key={g.id}
                  href={`/genres?genre=${encodeURIComponent(g.slug)}`}
                  className="atlas-neighbor-chip"
                  style={{ "--tone": tone(g) } as CSSProperties}
                >
                  <span className="atlas-tone-dot" aria-hidden="true" />
                  <span>{g.name}</span>
                  <span className="num atlas-neighbor-pct">{g.albumCount}</span>
                </Link>
              ))}
            </div>
          </section>
        )}

        {detail && detail.albums.length > 0 && (
          <section className="inspector-section" aria-labelledby="artist-discog-label">
            <h3 id="artist-discog-label" className="section-label">In your crate</h3>
            <ul className="atlas-album-list">
              {detail.albums.map((album) => {
                const score = formatRating(album.rating);
                return (
                  <li key={album.id}>
                    <Link href={`/?album=${encodeURIComponent(album.slug)}`} className="atlas-album-row">
                      <span className="atlas-mini-cover">
                        <CoverArt album={album} artists={[{ name: artist.name }]} />
                      </span>
                      <span className="atlas-album-copy">
                        <strong className="atlas-album-title">{album.title}</strong>
                        <small className="atlas-album-sub">
                          {album.releaseYear ?? "Year unknown"}
                          {album.releaseType !== "album" ? ` · ${album.releaseType.toUpperCase()}` : ""}
                          {album.status === "pending_review" ? " · Pending review" : ""}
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

        {detail && detail.relatedArtists.length > 0 && (
          <section className="inspector-section" aria-labelledby="artist-similar-label">
            <h3 id="artist-similar-label" className="section-label">Sonically similar artists</h3>
            <ul className="atlas-artist-pills">
              {detail.relatedArtists.map((rel) => (
                <li key={rel.id}>
                  <button
                    type="button"
                    className="atlas-artist-link"
                    onClick={() => onSelectArtist(rel.id)}
                  >
                    <span className="atlas-mini-avatar">
                      <Portrait artist={rel} />
                    </span>
                    <span className="atlas-artist-link-name">{rel.name}</span>
                    <span className="num atlas-artist-link-count">{Math.round(rel.similarity * 100)}%</span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    </>
  );

  if (!standalone) {
    return (
      <aside className="inspector atlas-inspector" aria-labelledby="artist-inspector-title">
        {content}
      </aside>
    );
  }
  return (
    <dialog
      ref={dialogRef}
      className="atlas-drawer-dialog"
      aria-labelledby="artist-inspector-title"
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

export function ArtistsIndex({
  atlas,
  initialSlug = null,
  initialGenre = null,
}: {
  atlas: PublicArtistsAtlas;
  initialSlug?: string | null;
  initialGenre?: string | null;
}) {
  const { artists, edges, allGenres, sprite } = atlas;
  const theme = useTheme();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const engineRef = useRef<AtlasCanvasEngine | null>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);

  const initialMatch = useMemo(
    () => (initialSlug ? artists.find((a) => a.slug === initialSlug)?.id ?? null : null),
    [artists, initialSlug],
  );
  const validInitialGenre = useMemo(
    () => (initialGenre && allGenres.some((g) => g.slug === initialGenre) ? initialGenre : ""),
    [allGenres, initialGenre],
  );
  const [prevInitialSlug, setPrevInitialSlug] = useState<string | null>(initialSlug);
  const [prevInitialGenre, setPrevInitialGenre] = useState<string | null>(initialGenre);
  const [view, setView] = useState<View>("wall");
  const [sort, setSort] = useState<SortBy>("albums");
  const [genreFilter, setGenreFilter] = useState<string>(validInitialGenre);
  const [query, setQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [activeOption, setActiveOption] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(initialMatch);
  const [hover, setHover] = useState<AtlasHover>(null);
  const [viewportLost, setViewportLost] = useState(false);
  const [visibleCount, setVisibleCount] = useState(PAGE_CHUNK);
  if (prevInitialSlug !== initialSlug) {
    setPrevInitialSlug(initialSlug);
    setSelectedId(initialMatch);
  }
  if (prevInitialGenre !== initialGenre) {
    setPrevInitialGenre(initialGenre);
    setGenreFilter(validInitialGenre);
    setVisibleCount(PAGE_CHUNK);
  }

  const deferred = useDeferredValue(query);
  const needle = normalizeName(deferred);

  const byId = useMemo(() => new Map(artists.map((a) => [a.id, a])), [artists]);
  const records = useMemo(() => artists.reduce((sum, { albumCount }) => sum + albumCount, 0), [artists]);
  const genreNameBySlug = useMemo(() => new Map(allGenres.map((g) => [g.slug, normalizeName(g.name)])), [allGenres]);

  const filtered = useMemo(() => {
    let list = artists;
    if (genreFilter) {
      list = list.filter((a) => a.genreSlugs.includes(genreFilter));
    }
    if (needle) {
      list = list.filter(({ name, genreSlugs }) =>
        normalizeName(name).includes(needle)
        || genreSlugs.some((slug) => (genreNameBySlug.get(slug) ?? slug).includes(needle)),
      );
    }
    const sorted = [...list];
    if (sort === "albums") {
      sorted.sort((a, b) => b.albumCount - a.albumCount || (b.avgRating ?? -1) - (a.avgRating ?? -1) || a.name.localeCompare(b.name));
    } else if (sort === "rating") {
      sorted.sort((a, b) => (b.avgRating ?? -1) - (a.avgRating ?? -1) || b.albumCount - a.albumCount || a.name.localeCompare(b.name));
    } else if (sort === "recent") {
      sorted.sort((a, b) => {
        const at = a.lastListenedAt ? Date.parse(a.lastListenedAt) : 0;
        const bt = b.lastListenedAt ? Date.parse(b.lastListenedAt) : 0;
        return bt - at || (b.latestYear ?? 0) - (a.latestYear ?? 0) || a.name.localeCompare(b.name);
      });
    } else {
      sorted.sort((a, b) => a.name.localeCompare(b.name));
    }
    return sorted;
  }, [artists, genreFilter, needle, sort, genreNameBySlug]);

  const selectedIdRef = useRef<string | null>(selectedId);
  useEffect(() => {
    selectedIdRef.current = selectedId;
    if (!selectedId) engineRef.current?.select(null, false);
  }, [selectedId]);

  const canvasNodes = useMemo<AtlasNodeInput[]>(() => artists.map((artist) => ({
    id: artist.id,
    slug: artist.slug,
    label: artist.name,
    subtitle: plural(artist.albumCount, "release"),
    count: artist.albumCount,
    weight: artist.albumCount,
    tone: artist.genres[0] ? tone(artist.genres[0]) : "#a93c26",
    hue: albumHue(artist.slug),
    initials: initials(artist.name),
    imageUrl: portraitSrc(artist),
    spriteIndex: artist.spriteIndex,
    x: artist.x,
    y: artist.y,
  })), [artists]);

  useEffect(() => {
    if (view !== "map" || !canvasRef.current) return;
    const instance = new AtlasCanvasEngine(canvasRef.current, "artist", {
      onHover: setHover,
      onSelect: setSelectedId,
      onViewportLost: setViewportLost,
    });
    engineRef.current = instance;
    instance.setData(canvasNodes, edges, sprite);
    if (selectedIdRef.current && byId.has(selectedIdRef.current)) {
      instance.flyTo(selectedIdRef.current);
    }
    return () => {
      instance.destroy();
      engineRef.current = null;
      setHover(null);
      setViewportLost(false);
    };
  }, [view, canvasNodes, edges, byId, sprite]);

  useEffect(() => {
    engineRef.current?.invalidateTheme();
  }, [theme]);

  useEffect(() => {
    if (view !== "map") return;
    const activeFilter = Boolean(needle || genreFilter);
    engineRef.current?.setMatches(activeFilter ? new Set(filtered.map((a) => a.id)) : new Set());
  }, [view, needle, genreFilter, filtered]);

  // Progressive infinite reveal for the Wall / List views so 1,400+ cards stay 60fps.
  useEffect(() => {
    if (view === "map" || visibleCount >= filtered.length) return;
    const el = sentinelRef.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisibleCount((prev) => Math.min(filtered.length, prev + PAGE_CHUNK));
        }
      },
      { rootMargin: "420px 0px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [view, visibleCount, filtered.length]);

  const selectArtist = useCallback((id: string | null, fly = true) => {
    setSelectedId(id);
    setSearchOpen(false);
    if (view === "map") {
      if (id && fly) engineRef.current?.flyTo(id);
      else engineRef.current?.select(id, false);
    }
  }, [view]);

  const selectedArtist = selectedId ? byId.get(selectedId) ?? null : null;
  const hoveredArtist = hover && hover.id !== selectedId ? byId.get(hover.id) ?? null : null;
  const searchResults = needle ? filtered.slice(0, 10) : [];
  const safeActiveOption = searchResults.length ? Math.min(activeOption, searchResults.length - 1) : 0;
  const showDropdown = view === "map" && searchOpen && Boolean(needle);
  const hasListbox = showDropdown && searchResults.length > 0;
  const displayed = filtered.slice(0, visibleCount);

  if (view === "map") {
    return (
      <div className="atlas-page">
        <h1 className="sr-only">Sonic artist map</h1>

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
              placeholder={`Locate among ${artists.length.toLocaleString("en-US")} artists…`}
              aria-label="Search artists"
              role="combobox"
              aria-expanded={hasListbox}
              aria-controls={hasListbox ? "artist-atlas-results" : undefined}
              aria-autocomplete="list"
              aria-activedescendant={hasListbox && searchResults[safeActiveOption] ? `artist-opt-${searchResults[safeActiveOption].id}` : undefined}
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
                  if (target) document.getElementById(`artist-opt-${target.id}`)?.scrollIntoView({ block: "nearest" });
                } else if (event.key === "ArrowUp") {
                  event.preventDefault();
                  const next = Math.max(0, safeActiveOption - 1);
                  setActiveOption(next);
                  const target = searchResults[next];
                  if (target) document.getElementById(`artist-opt-${target.id}`)?.scrollIntoView({ block: "nearest" });
                } else if (event.key === "Enter" && hasListbox && searchResults[safeActiveOption]) {
                  event.preventDefault();
                  selectArtist(searchResults[safeActiveOption].id, true);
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
              <button type="button" className="search-clear" aria-label="Clear artist search" onClick={() => setQuery("")}>
                <X aria-hidden="true" />
              </button>
            )}
            {showDropdown && (
              <div className="vibe-pop">
                {searchResults.length === 0 ? (
                  <p className="vibe-status">No artists match “{deferred.trim()}”.</p>
                ) : (
                  <>
                    <p className="vibe-status">
                      {plural(filtered.length, "artist")} · press Enter to fly there
                    </p>
                    <ul id="artist-atlas-results" role="listbox" aria-label="Matching artists" className="vibe-list">
                      {searchResults.map((artist, index) => (
                        <li
                          key={artist.id}
                          id={`artist-opt-${artist.id}`}
                          role="option"
                          aria-selected={index === safeActiveOption}
                          className="atlas-search-option"
                          onPointerDown={(e) => e.preventDefault()}
                          onPointerEnter={() => setActiveOption(index)}
                          onClick={() => selectArtist(artist.id, true)}
                        >
                          <span className="atlas-mini-avatar">
                            <Portrait artist={artist} />
                          </span>
                          <span className="atlas-search-option-name">{artist.name}</span>
                          <span className="num atlas-search-option-meta">{plural(artist.albumCount, "release")}</span>
                        </li>
                      ))}
                    </ul>
                  </>
                )}
              </div>
            )}
          </div>

          <select
            className="atlas-select"
            aria-label="Highlight artists by genre"
            value={genreFilter}
            onChange={(event) => setGenreFilter(event.target.value)}
          >
            <option value="">All genres</option>
            {allGenres.map((g) => (
              <option key={g.slug} value={g.slug}>{g.name} ({g.artistCount})</option>
            ))}
          </select>
        </div>

        <div className="graph-stage" data-inspecting={selectedArtist ? "" : undefined}>
          <canvas
            ref={canvasRef}
            className="graph-canvas"
            tabIndex={0}
            aria-label={`Interactive sonic map of ${artists.length} artists linked by audio and metadata similarity.`}
          />

          {!artists.length && (
            <div className="graph-status" role="status">No artists logged yet.</div>
          )}

          {hover && hoveredArtist && (
            <div className="graph-tooltip" style={{ left: hover.x, top: hover.y }} aria-hidden="true">
              <strong>{hoveredArtist.name}</strong>
              <span>
                {plural(hoveredArtist.albumCount, "release")}
                {hoveredArtist.avgRating != null ? ` · avg ${hoveredArtist.avgRating.toFixed(1)}` : ""}
              </span>
            </div>
          )}

          {viewportLost && (
            <button
              type="button"
              className="graph-lost-pill"
              onClick={() => engineRef.current?.fit(true)}
              title="No artists in view — recenter now (auto-recenters after 5s idle)"
            >
              <LocateFixed aria-hidden="true" />
              <span>Back to map</span>
            </button>
          )}

          <div className="atlas-caption">
            Clustered by hybrid album similarity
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

          {selectedArtist && (
            <ArtistInspector
              artist={selectedArtist}
              onSelectArtist={(id) => selectArtist(id, true)}
              onClose={() => selectArtist(null, false)}
            />
          )}
        </div>
      </div>
    );
  }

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

      <div className="index-toolbar atlas-sticky-toolbar">
        <div className="search-box" role="search">
          <Search className="search-icon" aria-hidden="true" />
          <input
            type="search"
            className="search-input"
            value={query}
            placeholder="Search artists or genres…"
            aria-label="Search artists"
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => {
              setQuery(event.target.value);
              setVisibleCount(PAGE_CHUNK);
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape" && query) {
                event.preventDefault();
                setQuery("");
                setVisibleCount(PAGE_CHUNK);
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
                setVisibleCount(PAGE_CHUNK);
              }}
            >
              <X aria-hidden="true" />
            </button>
          )}
        </div>

        <div className="toolbar-actions atlas-toolbar-filters">
          <select
            className="atlas-select"
            aria-label="Filter by genre"
            value={genreFilter}
            onChange={(event) => {
              setGenreFilter(event.target.value);
              setVisibleCount(PAGE_CHUNK);
            }}
          >
            <option value="">All genres</option>
            {allGenres.map((g) => (
              <option key={g.slug} value={g.slug}>{g.name} ({g.artistCount})</option>
            ))}
          </select>

          <select
            className="atlas-select"
            aria-label="Sort artists"
            value={sort}
            onChange={(event) => {
              setSort(event.target.value as SortBy);
              setVisibleCount(PAGE_CHUNK);
            }}
          >
            <option value="albums">Most logged</option>
            <option value="rating">Highest rated</option>
            <option value="recent">Recently played</option>
            <option value="name">A–Z</option>
          </select>

          <ViewToggle value={view} options={views} onChange={setView} />
        </div>
      </div>

      <p className="index-hint" aria-live="polite">
        {needle || genreFilter
          ? `${plural(filtered.length, "artist")} matching filters`
          : "Click any artist to open their crate dossier, discography, and sonically similar artists."}
      </p>

      {!filtered.length ? (
        <IndexEmpty
          query={deferred.trim() || genreFilter}
          onClear={() => {
            setQuery("");
            setGenreFilter("");
            setVisibleCount(PAGE_CHUNK);
          }}
        />
      ) : view === "wall" ? (
        <>
          <ul className="artist-shelf-grid">
            {displayed.map((artist) => {
              const avg = artist.avgRating != null ? artist.avgRating.toFixed(1) : null;
              const span = yearSpan(artist.earliestYear, artist.latestYear);
              return (
                <li key={artist.id}>
                  <button
                    type="button"
                    className="artist-shelf-card"
                    onClick={() => setSelectedId(artist.id)}
                  >
                    <div className="artist-shelf-visual">
                      <div className="artist-sleeve-fan" aria-hidden="true">
                        {artist.covers.slice(0, 3).map((cover, idx) => (
                          <span key={cover.slug} className={`artist-fan-sleeve fan-${idx}`}>
                            <CoverArt album={cover} artists={[{ name: artist.name }]} />
                          </span>
                        ))}
                      </div>
                      <span className="artist-shelf-face">
                        <Portrait artist={artist} />
                      </span>
                      {avg && <span className="artist-shelf-score num">{avg}</span>}
                    </div>
                    <div className="artist-shelf-body">
                      <span className="artist-shelf-name">{artist.name}</span>
                      <span className="artist-shelf-meta num">
                        {plural(artist.albumCount, "release")}
                        {span ? ` · ${span}` : ""}
                      </span>
                      {artist.genres.length > 0 && (
                        <span className="artist-shelf-tags">
                          {artist.genres.slice(0, 2).map((g) => (
                            <span
                              key={g.slug}
                              className="artist-shelf-tag"
                              style={{ "--tone": tone(g) } as CSSProperties}
                            >
                              {g.name}
                            </span>
                          ))}
                        </span>
                      )}
                    </div>
                  </button>
                </li>
              );
            })}
          </ul>
          {visibleCount < filtered.length && (
            <div ref={sentinelRef} className="atlas-load-more">
              <button
                type="button"
                className="btn-secondary"
                onClick={() => setVisibleCount((prev) => Math.min(filtered.length, prev + PAGE_CHUNK))}
              >
                Show more ({(filtered.length - visibleCount).toLocaleString("en-US")} remaining)
              </button>
            </div>
          )}
        </>
      ) : (
        <>
          <ul className="index-list">
            <li className="index-list-head" aria-hidden="true">
              <span />
              <span>Artist</span>
              <span>Avg</span>
              <span>Albums</span>
            </li>
            {displayed.map((artist) => (
              <li key={artist.id}>
                <button
                  type="button"
                  className="index-row atlas-row-btn"
                  onClick={() => setSelectedId(artist.id)}
                >
                  <span className="index-row-face">
                    <Portrait artist={artist} />
                  </span>
                  <span className="index-row-name">
                    {artist.name}
                    {artist.genres[0] && <small className="atlas-row-genre">{artist.genres[0].name}</small>}
                  </span>
                  <span className="index-row-meta num">{artist.avgRating == null ? "—" : `${artist.avgRating.toFixed(1)}`}</span>
                  <span className="index-row-count num">{artist.albumCount}</span>
                </button>
              </li>
            ))}
          </ul>
          {visibleCount < filtered.length && (
            <div ref={sentinelRef} className="atlas-load-more">
              <button
                type="button"
                className="btn-secondary"
                onClick={() => setVisibleCount((prev) => Math.min(filtered.length, prev + PAGE_CHUNK))}
              >
                Show more ({(filtered.length - visibleCount).toLocaleString("en-US")} remaining)
              </button>
            </div>
          )}
        </>
      )}

      {selectedArtist && (
        <ArtistInspector
          artist={selectedArtist}
          standalone
          onSelectArtist={(id) => setSelectedId(id)}
          onClose={() => setSelectedId(null)}
        />
      )}
    </div>
  );
}
