"use client";

import { ArrowUpRight, LayoutGrid, List, LocateFixed, Maximize, Minus, Orbit, Plus, RotateCw, Search, X } from "lucide-react";
import Link from "next/link";
import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";

import { AlbumSheetHost, type SheetSeed } from "@/components/public/album-sheet-host";
import type { AtlasCanvasEngine, AtlasEdgeInput, AtlasNodeInput } from "@/components/public/atlas-canvas";
import { albumHue, CoverArt } from "@/components/public/cover-art";
import {
  AtlasHoverTooltip, AtlasPagination, IndexEmpty, normalizeName, plural, ViewToggle,
  type AtlasTooltipHandle,
} from "@/components/public/discovery-index";
import { tone } from "@/components/public/genres-index";
import { useTheme } from "@/components/public/theme";
import type {
  BrowseArtist, PublicArtistDetail, PublicArtistsBrowse, PublicArtistsMap,
} from "@/components/public/types";
import { formatRating } from "@/lib/catalog-filters";
import { mediaUrl, type ThumbnailWidth } from "@/lib/media-path";

type View = "wall" | "map" | "list";
type SortBy = "albums" | "rating" | "recent" | "name";
type GenreMeta = PublicArtistsBrowse["allGenres"][number];

type IndexedArtist = BrowseArtist & {
  topGenres: GenreMeta[];
  genreSlugs: string[];
  searchKey: string;
  lastListenedTs: number;
};

const views = [
  { value: "map" as const, label: "Sonic Map", icon: <Orbit aria-hidden="true" /> },
  { value: "wall" as const, label: "Shelf", icon: <LayoutGrid aria-hidden="true" /> },
  { value: "list" as const, label: "List", icon: <List aria-hidden="true" /> },
];

const SHELF_PAGE_SIZE = 36;
const LIST_PAGE_SIZE = 50;
const INITIAL_DISCOG_COUNT = 12;

const artistDetailCache = new Map<string, PublicArtistDetail>();
function cacheArtistDetail(slug: string, data: PublicArtistDetail) {
  if (artistDetailCache.size >= 40) {
    const oldest = artistDetailCache.keys().next().value;
    if (oldest) artistDetailCache.delete(oldest);
  }
  artistDetailCache.set(slug, data);
}

export function artistHref(slug: string) {
  return `/?artist=${encodeURIComponent(slug)}`;
}

function portraitSrc(
  artist: Pick<BrowseArtist, "imagePath" | "imageUrl">,
  thumbWidth?: ThumbnailWidth,
) {
  return mediaUrl(artist.imagePath, thumbWidth) ?? (artist.imageUrl?.startsWith("https://") ? artist.imageUrl : null);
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

function Portrait({
  artist,
  thumbWidth = 192,
}: {
  artist: Pick<BrowseArtist, "slug" | "name" | "imagePath" | "imageUrl">;
  thumbWidth?: ThumbnailWidth;
}) {
  const src = portraitSrc(artist, thumbWidth);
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
  const [nonce, setNonce] = useState(0);
  const [state, setState] = useState<{ slug: string; data: PublicArtistDetail | null; failed: boolean } | null>(() =>
    slug && artistDetailCache.has(slug) ? { slug, data: artistDetailCache.get(slug)!, failed: false } : null,
  );
  useEffect(() => {
    if (!slug) return;
    const cached = artistDetailCache.get(slug);
    if (cached && nonce === 0) return;
    const abort = new AbortController();
    fetch(`/api/artists/${encodeURIComponent(slug)}`, { signal: abort.signal })
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(String(res.status)))))
      .then((data: PublicArtistDetail) => {
        if (!abort.signal.aborted) {
          cacheArtistDetail(slug, data);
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
  const cached = artistDetailCache.get(slug);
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

function ArtistInspector({
  artist,
  onSelectArtist,
  onClose,
  standalone = false,
}: {
  artist: IndexedArtist;
  onSelectArtist: (id: string) => void;
  onClose: () => void;
  standalone?: boolean;
}) {
  const { detail, loading, failed, retry } = useArtistDetail(artist.slug);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const onCloseRef = useRef(onClose);
  const [expandedSlug, setExpandedSlug] = useState<string | null>(null);
  const [sheetSeed, setSheetSeed] = useState<SheetSeed | null>(null);
  const showAllReleases = expandedSlug === artist.slug;

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  const rawAvg = detail?.artist.avgRating ?? artist.avgRating;
  const avg = rawAvg != null ? rawAvg.toFixed(1) : null;
  const span = yearSpan(detail?.artist.earliestYear ?? artist.earliestYear, detail?.artist.latestYear ?? artist.latestYear);

  // Open modal dialog once per standalone session so navigating related artists never tears it down.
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

  // Reset scroll and move focus to the heading whenever a new artist is opened.
  useEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
    titleRef.current?.focus({ preventScroll: true });
  }, [artist.slug]);

  const albums = detail?.albums ?? [];
  const visibleAlbums = showAllReleases ? albums : albums.slice(0, INITIAL_DISCOG_COUNT);

  const content = (
    <>
      <button type="button" className="icon-btn inspector-close" aria-label="Close artist dossier" onClick={onClose}>
        <X aria-hidden="true" />
      </button>
      <div ref={bodyRef} className="inspector-body">
        <div className="atlas-inspector-hero">
          <div className="atlas-dossier-avatar">
            <Portrait artist={artist} thumbWidth={192} />
          </div>
          <div className="inspector-heading">
            <span className="meta-badge">Artist</span>
            <h2 ref={titleRef} id="artist-inspector-title" className="inspector-title" tabIndex={-1}>{artist.name}</h2>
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
          <div className="inspector-section" role="status" aria-live="polite">
            <span className="sr-only">Loading artist dossier…</span>
            <span className="skeleton-line" />
            <span className="skeleton-line short" />
            <span className="skeleton-line" />
          </div>
        )}

        {failed && (
          <div className="inspector-section inspector-error-box" role="alert">
            <p className="inspector-error">Couldn’t load artist dossier right now.</p>
            <button type="button" className="btn-secondary atlas-retry-btn" onClick={retry}>
              <RotateCw aria-hidden="true" />
              <span>Retry</span>
            </button>
          </div>
        )}

        {detail && albums.length > 0 && (
          <section className="inspector-section" aria-labelledby="artist-discog-label">
            <h3 id="artist-discog-label" className="section-label">In your crate</h3>
            <ul className="atlas-album-list">
              {visibleAlbums.map((album) => {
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
                        favorite: album.favorite,
                        releaseType: album.releaseType,
                        releaseYear: album.releaseYear,
                        coverPath: album.coverPath,
                        coverUrl: album.coverUrl,
                        artists: [{ id: artist.id, slug: artist.slug, name: artist.name }],
                      })}
                    >
                      <span className="atlas-mini-cover">
                        <CoverArt album={album} artists={[{ name: artist.name }]} thumbWidth={96} />
                      </span>
                      <span className="atlas-album-copy">
                        <strong className="atlas-album-title">{album.title}</strong>
                        <small className="atlas-album-sub">
                          {album.releaseYear ?? "Year unknown"}
                          {album.releaseType !== "album" ? ` · ${album.releaseType.toUpperCase()}` : ""}
                          {album.status === "pending_review" ? " · Pending review" : ""}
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
            {albums.length > INITIAL_DISCOG_COUNT && !showAllReleases && (
              <button
                type="button"
                className="btn-secondary atlas-inline-more"
                onClick={() => setExpandedSlug(artist.slug)}
              >
                Show all {albums.length.toLocaleString("en-US")} releases
              </button>
            )}
          </section>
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
                  <span className="num atlas-neighbor-pct" aria-label={plural(g.albumCount, "album")}>{g.albumCount}</span>
                </Link>
              ))}
            </div>
          </section>
        )}

        {detail && detail.relatedArtists.length > 0 && (
          <section className="inspector-section" aria-labelledby="artist-similar-label">
            <h3 id="artist-similar-label" className="section-label">Sonically similar artists</h3>
            <ul className="atlas-artist-pills">
              {detail.relatedArtists.map((rel) => {
                const pct = Math.round(rel.similarity * 100);
                return (
                  <li key={rel.id}>
                    <button
                      type="button"
                      className="atlas-artist-link"
                      onClick={() => onSelectArtist(rel.id)}
                    >
                      <span className="atlas-mini-avatar">
                        <Portrait artist={rel} thumbWidth={96} />
                      </span>
                      <span className="atlas-artist-link-name">{rel.name}</span>
                      <span className="num atlas-artist-link-count">{pct}% match</span>
                    </button>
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
        <aside className="inspector atlas-inspector" aria-labelledby="artist-inspector-title">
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
      <AlbumSheetHost seed={sheetSeed} onClose={() => setSheetSeed(null)} />
    </>
  );
}

export function ArtistsIndex({
  browse,
  initialMap = null,
  initialSlug = null,
  initialGenre = null,
  initialView = "map",
}: {
  browse: PublicArtistsBrowse;
  initialMap?: PublicArtistsMap | null;
  initialSlug?: string | null;
  initialGenre?: string | null;
  initialView?: View;
}) {
  const { allGenres } = browse;
  const theme = useTheme();
  const compact = useCompactViewport();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const atlasBarRef = useRef<HTMLDivElement>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const engineRef = useRef<AtlasCanvasEngine | null>(null);
  const tooltipRef = useRef<AtlasTooltipHandle>(null);

  const artists = useMemo<IndexedArtist[]>(() => browse.artists.map((artist) => {
    const genres = artist.genreIndices.map((idx) => allGenres[idx]).filter(Boolean);
    const genreSlugs = genres.map((g) => g.slug);
    const searchKey = normalizeName(`${artist.name} ${genres.map((g) => g.name).join(" ")}`);
    return {
      ...artist,
      topGenres: genres.slice(0, 2),
      genreSlugs,
      searchKey,
      lastListenedTs: artist.lastListenedAt ? Date.parse(artist.lastListenedAt) : 0,
    };
  }), [browse.artists, allGenres]);

  const byId = useMemo(() => new Map(artists.map((a) => [a.id, a])), [artists]);
  const genreBySlug = useMemo(() => new Map(allGenres.map((g) => [g.slug, g])), [allGenres]);
  const records = useMemo(() => artists.reduce((sum, { albumCount }) => sum + albumCount, 0), [artists]);

  const initialMatch = useMemo(
    () => (initialSlug ? artists.find((a) => a.slug === initialSlug)?.id ?? null : null),
    [artists, initialSlug],
  );
  const validInitialGenre = useMemo(
    () => (initialGenre && genreBySlug.has(initialGenre) ? initialGenre : ""),
    [genreBySlug, initialGenre],
  );

  const [prevInitialSlug, setPrevInitialSlug] = useState<string | null>(initialSlug);
  const [prevInitialGenre, setPrevInitialGenre] = useState<string | null>(initialGenre);
  const [view, setView] = useState<View>(initialView);
  const [sort, setSort] = useState<SortBy>("albums");
  const [genreFilter, setGenreFilter] = useState<string>(validInitialGenre);
  const [query, setQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [activeOption, setActiveOption] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(initialMatch);
  const [viewportLost, setViewportLost] = useState(false);
  const [page, setPage] = useState(1);
  const [barInset, setBarInset] = useState(72);

  // Seeded from SSR when landing on Sonic Map; lazy-loaded on demand when arriving via Shelf/List.
  const [mapState, setMapState] = useState<{
    status: "idle" | "loading" | "ready" | "error";
    data: PublicArtistsMap | null;
  }>(() => (initialMap ? { status: "ready", data: initialMap } : { status: "idle", data: null }));
  const [mapRetryNonce, setMapRetryNonce] = useState(0);

  if (prevInitialSlug !== initialSlug) {
    setPrevInitialSlug(initialSlug);
    setSelectedId(initialMatch);
  }
  if (prevInitialGenre !== initialGenre) {
    setPrevInitialGenre(initialGenre);
    setGenreFilter(validInitialGenre);
    setPage(1);
  }

  const deferred = useDeferredValue(query);
  const needle = normalizeName(deferred);
  const liveNeedle = normalizeName(query);

  const filtered = useMemo(() => {
    let list = artists;
    if (genreFilter) {
      list = list.filter((a) => a.genreSlugs.includes(genreFilter));
    }
    if (needle) {
      list = list.filter((a) => a.searchKey.includes(needle));
    }
    const sorted = [...list];
    if (sort === "albums") {
      sorted.sort((a, b) => b.albumCount - a.albumCount || (b.avgRating ?? -1) - (a.avgRating ?? -1) || a.name.localeCompare(b.name));
    } else if (sort === "rating") {
      sorted.sort((a, b) => (b.avgRating ?? -1) - (a.avgRating ?? -1) || b.albumCount - a.albumCount || a.name.localeCompare(b.name));
    } else if (sort === "recent") {
      sorted.sort((a, b) => b.lastListenedTs - a.lastListenedTs || (b.latestYear ?? 0) - (a.latestYear ?? 0) || a.name.localeCompare(b.name));
    } else {
      sorted.sort((a, b) => a.name.localeCompare(b.name));
    }
    return sorted;
  }, [artists, genreFilter, needle, sort]);

  // Live (non-deferred) search dropdown matches so pressing Enter never selects a stale result.
  const liveSearchMatches = useMemo(() => {
    if (!liveNeedle) return [];
    const base = genreFilter ? artists.filter((a) => a.genreSlugs.includes(genreFilter)) : artists;
    return base.filter((a) => a.searchKey.includes(liveNeedle));
  }, [artists, genreFilter, liveNeedle]);

  const genreOptions = useMemo(() => (
    <>
      <option value="">All genres</option>
      {allGenres.map((g) => (
        <option key={g.slug} value={g.slug}>{g.name} ({g.artistCount})</option>
      ))}
    </>
  ), [allGenres]);

  // Fetch Sonic Map geometry + sprite only when the user visits Map view.
  useEffect(() => {
    if (view !== "map" || mapState.data) return;
    const abort = new AbortController();
    fetch("/api/artists?view=map", { signal: abort.signal })
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(String(res.status)))))
      .then((data: PublicArtistsMap) => {
        if (!abort.signal.aborted) setMapState({ status: "ready", data });
      })
      .catch(() => {
        if (!abort.signal.aborted) setMapState({ status: "error", data: null });
      });
    return () => abort.abort();
  }, [view, mapState.data, mapRetryNonce]);

  const selectedIdRef = useRef<string | null>(selectedId);
  useEffect(() => {
    selectedIdRef.current = selectedId;
    if (!selectedId) engineRef.current?.select(null, false);
  }, [selectedId]);

  // Measure floating HUD bar height so mobile camera clearance never hides selected nodes under wrapped controls.
  useEffect(() => {
    if (view !== "map") return;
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

  const mapPayload = useMemo(() => {
    const mapData = mapState.data;
    if (!mapData) return null;
    const posById = new Map(mapData.nodes.map((n) => [n.id, n]));
    const nodes: AtlasNodeInput[] = artists.map((artist) => {
      const geom = posById.get(artist.id);
      return {
        id: artist.id,
        slug: artist.slug,
        label: artist.name,
        subtitle: plural(artist.albumCount, "release"),
        count: artist.albumCount,
        weight: artist.albumCount,
        tone: artist.topGenres[0] ? tone(artist.topGenres[0]) : "#a93c26",
        hue: albumHue(artist.slug),
        initials: initials(artist.name),
        imageUrl: portraitSrc(artist, 192),
        spriteIndex: geom?.spriteIndex ?? null,
        x: geom?.x,
        y: geom?.y,
      };
    });
    const edges: AtlasEdgeInput[] = [];
    for (const [sIdx, tIdx, similarity, shared] of mapData.edges) {
      const source = mapData.nodes[sIdx]?.id;
      const target = mapData.nodes[tIdx]?.id;
      if (source && target) edges.push({ source, target, similarity, shared });
    }
    return { nodes, edges, sprite: mapData.sprite };
  }, [artists, mapState.data]);

  const activeFilterRef = useRef<ReadonlySet<string> | null>(null);
  const activeFilter = Boolean(needle || genreFilter);
  const activeMatchSet = useMemo<ReadonlySet<string> | null>(
    () => (activeFilter ? new Set(filtered.map((a) => a.id)) : null),
    [activeFilter, filtered],
  );
  useEffect(() => {
    activeFilterRef.current = activeMatchSet;
    if (view === "map") engineRef.current?.setMatches(activeMatchSet);
  }, [view, activeMatchSet]);

  // Dynamically load canvas engine only when Map view is active and data is ready.
  useEffect(() => {
    if (view !== "map" || !canvasRef.current || !mapPayload) return;
    let cancelled = false;
    let instance: AtlasCanvasEngine | null = null;
    const tooltip = tooltipRef.current;
    import("@/components/public/atlas-canvas").then(({ AtlasCanvasEngine: Engine }) => {
      if (cancelled || !canvasRef.current) return;
      instance = new Engine(canvasRef.current, "artist", {
        onHover: (hover) => tooltip?.setHover(hover),
        onSelect: setSelectedId,
        onViewportLost: setViewportLost,
      });
      engineRef.current = instance;
      instance.setTopInset(atlasBarRef.current ? Math.ceil(atlasBarRef.current.getBoundingClientRect().height) + 24 : 72);
      instance.setData(mapPayload.nodes, mapPayload.edges, mapPayload.sprite);
      instance.setMatches(activeFilterRef.current);
      if (selectedIdRef.current && byId.has(selectedIdRef.current)) {
        instance.flyTo(selectedIdRef.current);
      }
    });
    return () => {
      cancelled = true;
      instance?.destroy();
      engineRef.current = null;
      tooltip?.setHover(null);
      setViewportLost(false);
    };
  }, [view, mapPayload, byId]);

  useEffect(() => {
    engineRef.current?.invalidateTheme();
  }, [theme]);

  const selectArtist = useCallback((id: string | null, fly = true) => {
    setSelectedId(id);
    setSearchOpen(false);
    if (view === "map") {
      if (id && fly) engineRef.current?.flyTo(id);
      else engineRef.current?.select(id, false);
      if (!id) canvasRef.current?.focus({ preventScroll: true });
    }
  }, [view]);

  const resolveTooltip = useCallback((id: string) => {
    const artist = byId.get(id);
    if (!artist) return null;
    return {
      title: artist.name,
      subtitle: `${plural(artist.albumCount, "release")}${artist.avgRating != null ? ` · avg ${artist.avgRating.toFixed(1)}` : ""}`,
    };
  }, [byId]);

  const activeGenreName = genreFilter ? genreBySlug.get(genreFilter)?.name ?? genreFilter : null;
  const selectedArtist = selectedId ? byId.get(selectedId) ?? null : null;
  const searchResults = liveNeedle ? liveSearchMatches.slice(0, 10) : [];
  const safeActiveOption = searchResults.length ? Math.min(activeOption, searchResults.length - 1) : 0;
  const showDropdown = view === "map" && searchOpen && Boolean(liveNeedle);
  const hasListbox = showDropdown && searchResults.length > 0;

  const pageSize = view === "list" ? LIST_PAGE_SIZE : SHELF_PAGE_SIZE;
  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const startIdx = (safePage - 1) * pageSize;
  const displayed = filtered.slice(startIdx, startIdx + pageSize);
  const rangeStart = filtered.length ? startIdx + 1 : 0;
  const rangeEnd = startIdx + displayed.length;

  const goToPage = useCallback((next: number) => {
    setPage(next);
    const target = toolbarRef.current;
    if (target) {
      const top = target.getBoundingClientRect().top + window.scrollY - 84;
      window.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
    }
  }, []);

  const clearFilters = useCallback(() => {
    setQuery("");
    setGenreFilter("");
    setPage(1);
  }, []);

  if (view === "map") {
    const mapLoading = !mapPayload && mapState.status !== "error";
    const mapFailed = !mapPayload && mapState.status === "error";
    return (
      <div className="atlas-page" style={{ "--graph-top-offset": `${barInset}px` } as CSSProperties}>
        <h1 className="sr-only">Sonic artist map</h1>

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
                  <p className="vibe-status">No artists match “{query.trim()}”.</p>
                ) : (
                  <>
                    <p className="vibe-status">
                      {plural(liveSearchMatches.length, "artist")} · press Enter to fly there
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
                            <Portrait artist={artist} thumbWidth={96} />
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
            {genreOptions}
          </select>
        </div>

        <div className="graph-stage" data-inspecting={selectedArtist ? "" : undefined}>
          <canvas
            ref={canvasRef}
            className="graph-canvas"
            tabIndex={0}
            aria-label={`Interactive sonic map of ${artists.length} artists linked by audio and metadata similarity. Drag to pan, scroll or pinch to zoom, tap an artist to inspect.`}
          />

          {!artists.length && (
            <div className="graph-status" role="status">No artists logged yet.</div>
          )}

          {artists.length > 0 && mapLoading && (
            <div className="graph-status" role="status" aria-live="polite">
              Loading sonic map…
            </div>
          )}

          {artists.length > 0 && mapFailed && (
            <div className="graph-status atlas-status-error" role="alert">
              <span>Couldn’t load the sonic map.</span>
              <button
                type="button"
                className="atlas-status-action"
                onClick={() => {
                  setMapState({ status: "loading", data: null });
                  setMapRetryNonce((n) => n + 1);
                }}
              >
                Retry
              </button>
              <button type="button" className="atlas-status-action" onClick={() => setView("list")}>
                Open List
              </button>
            </div>
          )}

          {mapPayload && activeFilter && (
            <div className={`graph-status ${filtered.length === 0 ? "is-empty" : ""}`} role="status" aria-live="polite">
              <span>
                {filtered.length === 0
                  ? `No artists match${activeGenreName ? ` in ${activeGenreName}` : ""}${deferred.trim() ? ` “${deferred.trim()}”` : ""}`
                  : `${plural(filtered.length, "matching artist")}${activeGenreName ? ` in ${activeGenreName}` : ""}`}
              </span>
              <button type="button" className="atlas-status-action" onClick={clearFilters}>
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
              title="No artists in view — recenter now (auto-recenters after 5s idle)"
            >
              <LocateFixed aria-hidden="true" />
              <span>Back to map</span>
            </button>
          )}

          <div className="atlas-caption">
            <strong>Sonic Map</strong>
            <span className="dot" aria-hidden="true">·</span>
            <span>Drag to pan · Tap to inspect</span>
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

      <div ref={toolbarRef} className="index-toolbar atlas-sticky-toolbar">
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

        <div className="toolbar-actions atlas-toolbar-filters">
          <div className="atlas-filter-selects">
            <select
              className="atlas-select"
              aria-label="Filter by genre"
              value={genreFilter}
              onChange={(event) => {
                setGenreFilter(event.target.value);
                setPage(1);
              }}
            >
              {genreOptions}
            </select>

            <select
              className="atlas-select"
              aria-label="Sort artists"
              value={sort}
              onChange={(event) => {
                setSort(event.target.value as SortBy);
                setPage(1);
              }}
            >
              <option value="albums">Most logged</option>
              <option value="rating">Highest rated</option>
              <option value="recent">Recently played</option>
              <option value="name">A–Z</option>
            </select>
          </div>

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

      <div className="atlas-subbar">
        <p className="index-hint" aria-live="polite">
          {activeFilter
            ? `${plural(filtered.length, "artist")} matching filters`
            : "Select any artist for their crate discography and sonically similar neighbors."}
        </p>
        {activeGenreName && (
          <button
            type="button"
            className="atlas-active-chip"
            onClick={() => {
              setGenreFilter("");
              setPage(1);
            }}
          >
            <span>Genre: {activeGenreName}</span>
            <X aria-hidden="true" />
          </button>
        )}
      </div>

      {!filtered.length ? (
        <IndexEmpty
          query={deferred}
          filterLabel={activeGenreName}
          emptyTitle="No artists logged yet"
          emptyNote="Published albums will populate your artist shelf automatically."
          onClear={activeFilter ? clearFilters : undefined}
        />
      ) : view === "wall" ? (
        <>
          <ul className="artist-shelf-grid">
            {displayed.map((artist) => {
              const avg = artist.avgRating != null ? artist.avgRating.toFixed(1) : null;
              const span = yearSpan(artist.earliestYear, artist.latestYear);
              const sleeves = compact ? artist.covers.slice(0, 1) : artist.covers.slice(0, 2);
              return (
                <li key={artist.id}>
                  <button
                    type="button"
                    className="artist-shelf-card"
                    onClick={() => setSelectedId(artist.id)}
                  >
                    <div className="artist-shelf-visual">
                      <div className="artist-sleeve-fan" aria-hidden="true">
                        {sleeves.map((cover, idx) => (
                          <span key={cover.slug} className={`artist-fan-sleeve fan-${idx}`}>
                            <CoverArt album={cover} artists={[{ name: artist.name }]} thumbWidth={192} />
                          </span>
                        ))}
                      </div>
                      <span className="artist-shelf-face">
                        <Portrait artist={artist} thumbWidth={192} />
                      </span>
                      {avg && (
                        <span className="artist-shelf-score num" aria-label={`Average rating ${avg} out of 100`}>
                          avg {avg}
                        </span>
                      )}
                    </div>
                    <div className="artist-shelf-body">
                      <span className="artist-shelf-name">{artist.name}</span>
                      <span className="artist-shelf-meta num">
                        {plural(artist.albumCount, "release")}
                        {span ? ` · ${span}` : ""}
                      </span>
                      {artist.topGenres.length > 0 && (
                        <span className="artist-shelf-tags">
                          {artist.topGenres.map((g) => (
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
          <AtlasPagination
            page={safePage}
            totalPages={totalPages}
            start={rangeStart}
            end={rangeEnd}
            total={filtered.length}
            noun="artist"
            onPage={goToPage}
          />
        </>
      ) : (
        <>
          <ul className="index-list">
            <li className="index-list-head" aria-hidden="true">
              <span />
              <span>Artist</span>
              <span>Avg</span>
              <span>Releases</span>
            </li>
            {displayed.map((artist) => {
              const avg = artist.avgRating != null ? artist.avgRating.toFixed(1) : null;
              const primaryGenre = artist.topGenres[0]?.name ?? null;
              const rowLabel = [
                artist.name,
                primaryGenre,
                plural(artist.albumCount, "release"),
                avg ? `average rating ${avg} out of 100` : "unrated",
              ].filter(Boolean).join(", ");
              return (
                <li key={artist.id}>
                  <button
                    type="button"
                    className="index-row atlas-row-btn"
                    aria-label={rowLabel}
                    onClick={() => setSelectedId(artist.id)}
                  >
                    <span className="index-row-face" aria-hidden="true">
                      <Portrait artist={artist} thumbWidth={96} />
                    </span>
                    <span className="index-row-main" aria-hidden="true">
                      <span className="index-row-name">{artist.name}</span>
                      {primaryGenre && <small className="atlas-row-genre">{primaryGenre}</small>}
                    </span>
                    <span className="index-row-meta num" aria-hidden="true">{avg ?? "—"}</span>
                    <span className="index-row-count num" aria-hidden="true">{artist.albumCount}</span>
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
            total={filtered.length}
            noun="artist"
            onPage={goToPage}
          />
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
