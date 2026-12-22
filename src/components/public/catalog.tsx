"use client";

import { Dices, LoaderCircle, Search, SlidersHorizontal, X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { AlbumDialog } from "@/components/public/album-dialog";
import { ActiveChips, FilterDrawer, activeChips } from "@/components/public/catalog-filters";
import { CoverArt, artistLine } from "@/components/public/cover-art";
import { Crate, statusLabel } from "@/components/public/crate";
import { filterMonthEvent } from "@/components/public/home-hero";
import { bootstrapVisitor } from "@/components/public/like-button";
import { isTouchPrimary, prefersReducedMotion } from "@/components/public/theme";
import type { AlbumDetailData, CatalogAlbum, CatalogFacets, CatalogPage, SimilarAlbumMatch } from "@/components/public/types";
import {
  activeFilterCount, catalogPageSize, catalogSorts, drawerDefaults, filtersToParams, formatRating, isSearching,
  type CatalogFilters, type CatalogSort,
} from "@/lib/catalog-filters";

export const openAlbumEvent = "albumlog:open-album";
export const albumModalClosedEvent = "albumlog:album-modal-closed";

type OpenAlbum = {
  album: CatalogAlbum;
  detail: AlbumDetailData | null;
  error: string | null;
  returnSlug: string | null;
  fromRecap?: boolean;
  pushedHistory?: boolean;
};
type ModalHistoryEntry = { album: CatalogAlbum; detail: AlbumDetailData | null };

function catalogUrl(key: string, extra: Record<string, string | number>) {
  const params = new URLSearchParams(key);
  for (const [name, value] of Object.entries(extra)) params.set(name, String(value));
  return `/api/catalog?${params}`;
}

function sleeveButton(slug: string | null) {
  return slug ? document.querySelector<HTMLElement>(`.sleeve[data-album-slug="${CSS.escape(slug)}"]`) : null;
}

function seedAlbumFromSimilar(match: SimilarAlbumMatch): CatalogAlbum {
  return {
    id: match.id,
    slug: match.slug,
    title: match.title,
    sortTitle: null,
    status: match.status,
    rating: match.rating,
    favorite: false,
    releaseType: match.releaseType,
    releaseDate: null,
    releaseYear: null,
    explicit: false,
    unreleased: false,
    totalTracks: null,
    lengthMs: null,
    coverUrl: match.coverUrl,
    coverPath: match.coverPath,
    spotifyId: null,
    spotifyUrl: null,
    lastfmUrl: null,
    lastfmListeners: null,
    lastfmPlaycount: null,
    deezerFans: null,
    listenCount: 0,
    firstListenedAt: null,
    lastListenedAt: null,
    artists: match.artists.map((artist) => ({ ...artist, imageUrl: null, imagePath: null, role: "primary" })),
    genres: [],
  };
}

export function Catalog({ initialFilters, initialPage, facets: initialFacets, initialAlbum }: {
  initialFilters: CatalogFilters;
  initialPage: CatalogPage;
  facets: CatalogFacets;
  initialAlbum: AlbumDetailData | null;
}) {
  const [filters, setFilters] = useState(initialFilters);
  const [facets, setFacets] = useState(initialFacets);
  const [facetsLoaded, setFacetsLoaded] = useState(false);
  const [searchText, setSearchText] = useState(initialFilters.q);
  const [data, setData] = useState(initialPage);
  const [loadedKey, setLoadedKey] = useState(() => filtersToParams(initialFilters).toString());
  const [failure, setFailure] = useState<{ key: string; message: string } | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [lifted, setLifted] = useState<{ index: number; picked: boolean } | null>(null);
  const [preview, setPreview] = useState<number | null>(null);
  const [open, setOpen] = useState<OpenAlbum | null>(
    initialAlbum && { album: initialAlbum, detail: initialAlbum, error: null, returnSlug: null },
  );
  const [backStack, setBackStack] = useState<ModalHistoryEntry[]>([]);
  const [syncedInitialId, setSyncedInitialId] = useState<string | null>(initialAlbum?.id ?? null);
  const [shownKey, setShownKey] = useState(loadedKey);
  const [exhaustedKey, setExhaustedKey] = useState<string | null>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const loadMoreRef = useRef<HTMLDivElement>(null);
  const pickTimer = useRef<number>(0);
  const moreRequest = useRef<AbortController | null>(null);
  const albumRequest = useRef<AbortController | null>(null);
  const openRef = useRef<OpenAlbum | null>(open);
  const backStackRef = useRef<ModalHistoryEntry[]>(backStack);
  const ignoreNextPopRef = useRef(false);
  useEffect(() => {
    openRef.current = open;
    backStackRef.current = backStack;
  });

  const key = filtersToParams(filters).toString();
  const loading = key !== loadedKey && failure?.key !== key;
  const albums = data.albums;

  // Sync client-side navigation to /?album=<slug> while the catalog is already mounted.
  if ((initialAlbum?.id ?? null) !== syncedInitialId) {
    setSyncedInitialId(initialAlbum?.id ?? null);
    if (initialAlbum) {
      setOpen({ album: initialAlbum, detail: initialAlbum, error: null, returnSlug: null });
    }
  }

  // New query results invalidate lane positions; keep lift/preview intact when appending pages.
  if (shownKey !== loadedKey) {
    setShownKey(loadedKey);
    setLifted(null);
    setPreview(null);
  }

  // A new query drops any earlier failure, so returning to a key that failed before
  // shows the retry as loading instead of the stale error.
  const update = useCallback((patch: Partial<CatalogFilters>) => {
    setFailure(null);
    setFilters((current) => ({ ...current, ...patch }));
    if (patch.q !== undefined) setSearchText(patch.q);
  }, []);

  // Debounce typing into the query; everything else applies immediately.
  useEffect(() => {
    if (searchText === filters.q) return;
    const timer = window.setTimeout(() => {
      setFailure(null);
      setFilters((current) => ({ ...current, q: searchText }));
    }, 250);
    return () => window.clearTimeout(timer);
  }, [searchText, filters.q]);

  useEffect(() => {
    if (key === loadedKey) return;
    const controller = new AbortController();
    fetch(catalogUrl(key, { limit: catalogPageSize }), { signal: controller.signal })
      .then(async (response) => {
        if (response.status === 400) throw new Error("Those filters don't fit together. Check that each range starts before it ends.");
        if (!response.ok) throw new Error("The crate didn't load. Try again in a moment.");
        const next: CatalogPage = await response.json();
        if (controller.signal.aborted) return;
        setData(next);
        setLoadedKey(key);
        setExhaustedKey(null);
        setFailure(null);
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setFailure({ key, message: error instanceof Error ? error.message : String(error) });
      });
    return () => controller.abort();
  }, [key, loadedKey]);

  useLayoutEffect(() => () => moreRequest.current?.abort(), [key]);

  // Keep the address bar shareable: filters plus the open album.
  useEffect(() => {
    const params = new URLSearchParams(key);
    if (open) params.set("album", open.album.slug);
    const search = params.size ? `?${params}` : "";
    if (search !== window.location.search) window.history.replaceState(window.history.state, "", `/${search}`);
  }, [key, open]);

  useEffect(() => {
    if (!drawerOpen || facetsLoaded) return;
    const controller = new AbortController();
    fetch("/api/catalog/facets?lean=1", { cache: "no-store", signal: controller.signal })
      .then((res) => (res.ok ? res.json() : null))
      .then((loaded: CatalogFacets | null) => {
        if (!controller.signal.aborted && loaded) {
          setFacets(loaded);
          setFacetsLoaded(true);
        }
      })
      .catch(() => {});
    return () => controller.abort();
  }, [drawerOpen, facetsLoaded]);

  useEffect(() => {
    const onMonth = (event: Event) => {
      const detail = (event as CustomEvent<{ from?: string; to?: string }>).detail;
      if (!detail?.from || !detail?.to) return;
      update({ ...drawerDefaults, listenedFrom: detail.from, listenedTo: detail.to });
    };
    window.addEventListener(filterMonthEvent, onMonth);
    return () => window.removeEventListener(filterMonthEvent, onMonth);
  }, [update]);

  useEffect(() => {
    void bootstrapVisitor();
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement;
      if (event.key === "/" && !target.closest("input, textarea, select, dialog")) {
        event.preventDefault();
        searchInput.current?.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      window.clearTimeout(pickTimer.current);
      albumRequest.current?.abort();
    };
  }, []);

  // On touch, a tap outside the crate or dock drops the previewed sleeve.
  useEffect(() => {
    if (preview === null) return;
    const onPointer = (event: PointerEvent) => {
      if (!(event.target as HTMLElement).closest(".sleeve, .preview-dock")) {
        setPreview(null);
        setLifted(null);
      }
    };
    document.addEventListener("pointerdown", onPointer);
    return () => document.removeEventListener("pointerdown", onPointer);
  }, [preview]);

  const openAlbum = useCallback((
    album: CatalogAlbum,
    options?: {
      keepReturnSlug?: boolean;
      initialDetail?: AlbumDetailData | null;
      keepBackStack?: boolean;
      fromRecap?: boolean;
      pushedHistory?: boolean;
    },
  ) => {
    albumRequest.current?.abort();
    const controller = new AbortController();
    albumRequest.current = controller;
    if (!options?.keepBackStack) setBackStack([]);
    setOpen((current) => {
      const fromRecap = options?.fromRecap ?? (options?.keepBackStack ? current?.fromRecap : false);
      const pushedHistory = options?.pushedHistory ?? (options?.keepBackStack ? current?.pushedHistory : false);
      return {
        album,
        detail: options?.initialDetail ?? null,
        error: null,
        returnSlug: fromRecap ? null : options?.keepReturnSlug ? (current?.returnSlug ?? album.slug) : album.slug,
        fromRecap,
        pushedHistory,
      };
    });
    setPreview(null);
    if (options?.initialDetail) return;
    fetch(`/api/albums/${encodeURIComponent(album.slug)}`, { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(response.status === 404 ? "This record is no longer in the crate." : "The sleeve didn't load.");
        const detail: AlbumDetailData = await response.json();
        if (controller.signal.aborted) return;
        setOpen((current) => current?.album.slug === album.slug ? { ...current, album: detail, detail } : current);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        const message = error instanceof Error ? error.message : "The sleeve didn't load.";
        setOpen((current) => current?.album.slug === album.slug ? { ...current, error: message } : current);
      });
  }, []);

  const openSimilarAlbum = useCallback((match: SimilarAlbumMatch) => {
    const currentOpen = openRef.current;
    if (currentOpen) {
      setBackStack((stack) => [...stack.slice(-19), { album: currentOpen.album, detail: currentOpen.detail }]);
    }
    const params = new URLSearchParams(key);
    params.set("album", match.slug);
    const nextSearch = `?${params}`;
    if (nextSearch !== window.location.search) {
      window.history.pushState(window.history.state, "", `/${nextSearch}`);
    }
    const existing = albums.find((item) => item.id === match.id || item.slug === match.slug);
    openAlbum(existing ?? seedAlbumFromSimilar(match), { keepReturnSlug: true, keepBackStack: true });
  }, [albums, key, openAlbum]);

  useEffect(() => {
    const onPopState = () => {
      if (ignoreNextPopRef.current) {
        ignoreNextPopRef.current = false;
        return;
      }
      const slug = new URLSearchParams(window.location.search).get("album");
      if (!slug) {
        const hadOpen = Boolean(openRef.current);
        albumRequest.current?.abort();
        openRef.current = null;
        setBackStack([]);
        setOpen(null);
        if (hadOpen) window.dispatchEvent(new CustomEvent(albumModalClosedEvent, { detail: { navigated: false } }));
        return;
      }
      if (openRef.current?.album.slug === slug) return;
      const stack = backStackRef.current;
      const previous = stack.at(-1);
      if (previous && previous.album.slug === slug) {
        setBackStack(stack.slice(0, -1));
        openAlbum(previous.album, {
          keepReturnSlug: true,
          keepBackStack: true,
          initialDetail: previous.detail,
        });
        return;
      }
      const existing = albums.find((item) => item.slug === slug);
      if (existing) {
        openAlbum(existing, { keepReturnSlug: true, keepBackStack: true });
        return;
      }
      albumRequest.current?.abort();
      const controller = new AbortController();
      albumRequest.current = controller;
      fetch(`/api/albums/${encodeURIComponent(slug)}`, { cache: "no-store", signal: controller.signal })
        .then(async (response) => {
          if (!response.ok) return;
          const loaded: AlbumDetailData = await response.json();
          if (controller.signal.aborted) return;
          setOpen((current) => ({
            album: loaded,
            detail: loaded,
            error: null,
            returnSlug: current?.returnSlug ?? null,
          }));
        })
        .catch(() => {});
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [albums, openAlbum]);

  useEffect(() => {
    const onOpenAlbum = (event: Event) => {
      const detail = (event as CustomEvent<{ slug?: string; album?: CatalogAlbum; fromRecap?: boolean }>).detail;
      if (!detail?.slug) return;
      const fromRecap = Boolean(detail.fromRecap);
      let pushedHistory = false;
      const params = new URLSearchParams(key);
      params.set("album", detail.slug);
      const search = `?${params}`;
      if (window.location.search !== search) {
        const baseState = window.history.state && typeof window.history.state === "object"
          ? (window.history.state as Record<string, unknown>)
          : {};
        window.history.pushState({ ...baseState, albumlogRecapModal: true }, "", `/${search}`);
        pushedHistory = true;
      }
      const existing = detail.album ?? albums.find((item) => item.slug === detail.slug);
      if (existing) {
        openAlbum(existing, { fromRecap, pushedHistory });
        return;
      }
      fetch(`/api/albums/${encodeURIComponent(detail.slug)}`, { cache: "no-store" })
        .then(async (response) => {
          if (!response.ok) return;
          const loaded: AlbumDetailData = await response.json();
          setOpen({ album: loaded, detail: loaded, error: null, returnSlug: null, fromRecap, pushedHistory });
        })
        .catch(() => {});
    };
    window.addEventListener(openAlbumEvent, onOpenAlbum);
    return () => window.removeEventListener(openAlbumEvent, onOpenAlbum);
  }, [albums, key, openAlbum]);

  const onLift = useCallback((index: number) => setLifted({ index, picked: false }), []);
  const onLeave = useCallback(() => {
    if (!isTouchPrimary()) setLifted(null);
  }, []);
  const onBlur = useCallback((index: number) => {
    if (!isTouchPrimary()) setLifted((current) => current?.index === index && !current.picked ? null : current);
  }, []);
  const onActivate = useCallback((index: number) => {
    if (isTouchPrimary() && preview !== index) {
      setLifted({ index, picked: false });
      setPreview(index);
      return;
    }
    openAlbum(albums[index]);
  }, [albums, openAlbum, preview]);

  async function flipPick() {
    if (!data.total) return;
    window.clearTimeout(pickTimer.current);
    const page = 1 + Math.floor(Math.random() * data.total);
    const response = await fetch(catalogUrl(key, { limit: 1, page })).catch(() => null);
    const [album]: CatalogAlbum[] = response?.ok ? (await response.json()).albums : [];
    if (!album) return;
    const index = albums.findIndex(({ id }) => id === album.id);
    if (index < 0) return openAlbum(album);
    const reduced = prefersReducedMotion();
    setLifted({ index, picked: true });
    if (isTouchPrimary()) setPreview(index);
    sleeveButton(album.slug)?.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "center" });
    pickTimer.current = window.setTimeout(() => openAlbum(album), reduced ? 0 : 520);
  }

  const hasMore = key === loadedKey && exhaustedKey !== key && albums.length < data.total;
  const error = failure?.key === key ? failure.message : null;

  const loadMore = useCallback(async () => {
    if (key !== loadedKey || (moreRequest.current && !moreRequest.current.signal.aborted)) return;
    const controller = new AbortController();
    moreRequest.current = controller;
    const { signal } = controller;
    setLoadingMore(true);
    setFailure(null);
    try {
      const response = await fetch(catalogUrl(key, { limit: catalogPageSize, page: data.page + 1 }), { signal });
      if (!response.ok) throw new Error();
      const next: CatalogPage = await response.json();
      if (signal.aborted) return;
      const seen = new Set(albums.map(({ id }) => id));
      const added = next.albums.filter(({ id }) => !seen.has(id));
      if (added.length === 0 || next.page * next.limit >= next.total) {
        setExhaustedKey(key);
      }
      setData({ ...next, albums: [...albums, ...added] });
    } catch {
      if (!signal.aborted) setFailure({ key, message: "More records didn't load. Try again." });
    } finally {
      if (moreRequest.current === controller) {
        moreRequest.current = null;
        setLoadingMore(false);
      }
    }
  }, [key, loadedKey, data.page, albums]);

  useEffect(() => {
    const sentinel = loadMoreRef.current;
    if (!sentinel || !hasMore || loadingMore || error) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) void loadMore();
      },
      { rootMargin: "200px 0px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMore, loadingMore, error, loadMore]);

  const closeAlbumModal = useCallback((navigated = false) => {
    const current = openRef.current;
    const shouldPopHistory = !navigated
      && Boolean(current?.pushedHistory)
      && backStackRef.current.length === 0
      && Boolean(window.history.state && typeof window.history.state === "object" && (window.history.state as { albumlogRecapModal?: boolean }).albumlogRecapModal);
    albumRequest.current?.abort();
    openRef.current = null;
    if (shouldPopHistory) ignoreNextPopRef.current = true;
    setBackStack([]);
    setOpen(null);
    window.dispatchEvent(new CustomEvent(albumModalClosedEvent, { detail: { navigated } }));
    if (shouldPopHistory) window.history.back();
  }, []);

  const filterLinks = {
    onArtist: (slug: string) => {
      const match = openRef.current?.album.artists.find((a) => a.slug === slug);
      if (match) {
        setFacets((prev) => prev.artists.some((a) => a.slug === slug) ? prev : { ...prev, artists: [...prev.artists, { slug: match.slug, name: match.name }] });
      }
      closeAlbumModal(true);
      update({ ...drawerDefaults, q: "", artist: [slug] });
    },
    onGenre: (slug: string) => {
      const match = openRef.current?.album.genres.find((g) => g.slug === slug);
      if (match) {
        setFacets((prev) => prev.genres.some((g) => g.slug === slug) ? prev : { ...prev, genres: [...prev.genres, { slug: match.slug, name: match.name }] });
      }
      closeAlbumModal(true);
      update({ ...drawerDefaults, q: "", genre: [slug] });
    },
  };
  const openIndex = open ? albums.findIndex(({ id }) => id === open.album.id) : -1;
  const nav = {
    prev: openIndex > 0 ? () => openAlbum(albums[openIndex - 1], { fromRecap: open?.fromRecap, pushedHistory: open?.pushedHistory }) : undefined,
    next: openIndex >= 0 && openIndex < albums.length - 1 ? () => openAlbum(albums[openIndex + 1], { fromRecap: open?.fromRecap, pushedHistory: open?.pushedHistory }) : undefined,
  };
  const backTarget = backStack.at(-1);
  const back = backTarget
    ? { label: backTarget.album.title, onClick: () => window.history.back() }
    : open?.fromRecap
      ? { label: "Back to recap", onClick: () => closeAlbumModal(false) }
      : undefined;

  const searching = isSearching(filters);
  const queued = albums.filter(({ status }) => status === "listen_to").length;
  const chips = activeChips(filters, facets);
  const filterCount = activeFilterCount(filters);
  const previewAlbum = preview === null ? null : albums[preview];

  return (
    <div className="catalog">
      <h1 className="sr-only">The crate</h1>

      <section className="catalog-controls" aria-label="Search and filter the catalog">
        <div className="toolbar">
          <div className="search-box">
            <Search className="search-icon" aria-hidden="true" />
            <input
              ref={searchInput} type="search" className="search-input" value={searchText} maxLength={200}
              placeholder="Search albums, artists, genres, queue" aria-label="Search the catalog" aria-keyshortcuts="/"
              onChange={(event) => setSearchText(event.target.value)}
            />
            {searchText ? (
              <button type="button" className="search-clear" aria-label="Clear search" onClick={() => update({ q: "" })}>
                <X aria-hidden="true" />
              </button>
            ) : <kbd className="search-kbd" aria-hidden="true">/</kbd>}
          </div>
          <button
            type="button" className="ctrl-btn" aria-expanded={drawerOpen} aria-controls="catalog-filters"
            onClick={() => setDrawerOpen(!drawerOpen)}
          >
            <SlidersHorizontal aria-hidden="true" /> Filters
            {filterCount > 0 && <span className="ctrl-count">{filterCount}</span>}
          </button>
          <label className="sort-wrap">
            <span className="sr-only">Sort</span>
            <select className="ctrl-btn sort-select" value={filters.sort} onChange={(event) => update({ sort: event.target.value as CatalogSort })}>
              {catalogSorts.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
          <button type="button" className="ctrl-btn flip-btn" onClick={flipPick} disabled={loading || !data.total}>
            <Dices aria-hidden="true" /> Flip pick
          </button>
        </div>

        <div className="quick-shelf" role="group" aria-label="Quick shelves">
          <button
            type="button"
            className="shelf-pill"
            aria-pressed={!filters.favorite && filters.ratingMin === null && !filters.includeListenTo && !filters.releaseType && !filters.genre.length && !filters.artist.length && !filters.listenedFrom && !filters.releaseFrom && !filters.q}
            onClick={() => update({ ...drawerDefaults, q: "" })}
          >
            All played
          </button>
          <button
            type="button"
            className="shelf-pill"
            aria-pressed={filters.favorite}
            onClick={() => update({ favorite: !filters.favorite })}
          >
            ★ Favorites
          </button>
          <button
            type="button"
            className="shelf-pill"
            aria-pressed={filters.ratingMin === 80 && filters.ratingMax === null}
            onClick={() => update(filters.ratingMin === 80 && filters.ratingMax === null ? { ratingMin: null, ratingMax: null } : { ratingMin: 80, ratingMax: null, sort: "rating" })}
          >
            80+ Rated
          </button>
          <button
            type="button"
            className="shelf-pill"
            aria-pressed={filters.releaseType === "album"}
            onClick={() => update({ releaseType: filters.releaseType === "album" ? null : "album" })}
          >
            LPs
          </button>
          <button
            type="button"
            className="shelf-pill"
            aria-pressed={filters.releaseType === "ep"}
            onClick={() => update({ releaseType: filters.releaseType === "ep" ? null : "ep" })}
          >
            EPs
          </button>
          <button
            type="button"
            className="shelf-pill"
            aria-pressed={filters.includeListenTo}
            onClick={() => update({ includeListenTo: !filters.includeListenTo })}
          >
            + Listen-to
          </button>
          <span className="shelf-count num" aria-live="polite">
            {loading ? "…" : `${data.total} ${searching ? (data.total === 1 ? "match" : "matches") : (data.total === 1 ? "record" : "records")}`}
          </span>
        </div>

        {drawerOpen && <FilterDrawer id="catalog-filters" filters={filters} facets={facets} update={update} />}

        {(chips.length > 0 || (searching && queued > 0)) && (
          <div className="status-strip">
            {searching && queued > 0 && <span className="scope-pill">incl. {queued} queued</span>}
            <ActiveChips chips={chips} update={update} />
          </div>
        )}
      </section>

      {error && <p className="catalog-error" role="alert">{error}</p>}

      <section className="crate-stage" aria-label="Record crate" aria-busy={loading} data-loading={loading || undefined}>
        {albums.length ? (
          <Crate
            albums={albums} lifted={lifted?.index ?? null} picked={lifted?.picked ?? false}
            onLift={onLift} onActivate={onActivate} onBlur={onBlur} onLeave={onLeave}
          />
        ) : !loading && (
          <div className="empty-state">
            <h2>Nothing in this crate</h2>
            <p>{searching ? `No sleeves match “${filters.q.trim()}”.` : "No records match these filters."}</p>
            <button type="button" className="btn-secondary" onClick={() => update({ ...drawerDefaults, q: "" })}>Reset search and filters</button>
          </div>
        )}
        {hasMore && (
          <div ref={loadMoreRef} className="load-more" aria-live="polite">
            {error ? (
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
      </section>

      {previewAlbum && (
        <div className="preview-dock" aria-live="polite">
          <span className="dock-cover"><CoverArt album={previewAlbum} artists={previewAlbum.artists} sizes="48px" thumbWidth={96} /></span>
          <span className="dock-info">
            <span className="dock-title">{previewAlbum.title}</span>
            <span className="dock-sub">
              {artistLine(previewAlbum.artists)}
              {previewAlbum.releaseYear ? ` · ${previewAlbum.releaseYear}` : ""}
              {" · "}{statusLabel(previewAlbum) ?? (formatRating(previewAlbum.rating) ? <span className="num">{formatRating(previewAlbum.rating)}/100</span> : "Unrated")}
            </span>
          </span>
          <button type="button" className="btn-primary" onClick={() => openAlbum(previewAlbum)}>Open</button>
          <button type="button" className="icon-btn" aria-label="Dismiss preview" onClick={() => { setPreview(null); setLifted(null); }}>
            <X aria-hidden="true" />
          </button>
        </div>
      )}

      {open && (
        <AlbumDialog
          key="album-dialog" album={open.album} detail={open.detail} error={open.error} links={filterLinks} nav={nav}
          back={back}
          onSelectAlbum={openSimilarAlbum}
          onClose={() => closeAlbumModal(false)}
          onNavigate={() => closeAlbumModal(true)}
          returnFocus={() => sleeveButton(open.returnSlug)}
        />
      )}
    </div>
  );
}
