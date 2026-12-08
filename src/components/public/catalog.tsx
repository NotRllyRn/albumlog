"use client";

import { Dices, Search, SlidersHorizontal, X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { AlbumDialog } from "@/components/public/album-dialog";
import { ActiveChips, FilterDrawer, activeChips } from "@/components/public/catalog-filters";
import { CoverArt, artistLine } from "@/components/public/cover-art";
import { Crate, statusLabel } from "@/components/public/crate";
import { bootstrapVisitor } from "@/components/public/like-button";
import { isTouchPrimary, prefersReducedMotion } from "@/components/public/theme";
import type { AlbumDetailData, CatalogAlbum, CatalogFacets, CatalogPage } from "@/components/public/types";
import {
  activeFilterCount, catalogPageSize, catalogSorts, drawerDefaults, filtersToParams, formatRating, isSearching,
  type CatalogFilters, type CatalogSort,
} from "@/lib/catalog-filters";

export const openAlbumEvent = "albumlog:open-album";

type OpenAlbum = { album: CatalogAlbum; detail: AlbumDetailData | null; error: string | null; returnSlug: string | null };

function catalogUrl(key: string, extra: Record<string, string | number>) {
  const params = new URLSearchParams(key);
  for (const [name, value] of Object.entries(extra)) params.set(name, String(value));
  return `/api/catalog?${params}`;
}

function sleeveButton(slug: string | null) {
  return slug ? document.querySelector<HTMLElement>(`.sleeve[data-album-slug="${CSS.escape(slug)}"]`) : null;
}

export function Catalog({ initialFilters, initialPage, facets, initialAlbum }: {
  initialFilters: CatalogFilters;
  initialPage: CatalogPage;
  facets: CatalogFacets;
  initialAlbum: AlbumDetailData | null;
}) {
  const [filters, setFilters] = useState(initialFilters);
  const [searchText, setSearchText] = useState(initialFilters.q);
  const [data, setData] = useState(initialPage);
  const [loadedKey, setLoadedKey] = useState(() => filtersToParams(initialFilters).toString());
  const [failure, setFailure] = useState<{ key: string; message: string } | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(() => activeFilterCount(initialFilters) > 0);
  const [lifted, setLifted] = useState<{ index: number; picked: boolean } | null>(null);
  const [preview, setPreview] = useState<number | null>(null);
  const [open, setOpen] = useState<OpenAlbum | null>(
    initialAlbum && { album: initialAlbum, detail: initialAlbum, error: null, returnSlug: null },
  );
  const [syncedInitialId, setSyncedInitialId] = useState<string | null>(initialAlbum?.id ?? null);
  const [shownAlbums, setShownAlbums] = useState(data.albums);
  const searchInput = useRef<HTMLInputElement>(null);
  const pickTimer = useRef<number>(0);
  const moreRequest = useRef<AbortController | null>(null);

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

  // New results invalidate lane positions; reset lift state while rendering (no effect round trip).
  if (shownAlbums !== albums) {
    setShownAlbums(albums);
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

  const openAlbum = useCallback((album: CatalogAlbum) => {
    setOpen({ album, detail: null, error: null, returnSlug: album.slug });
    setPreview(null);
    fetch(`/api/albums/${encodeURIComponent(album.slug)}`, { cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw new Error(response.status === 404 ? "This record is no longer in the crate." : "The sleeve didn't load.");
        const detail: AlbumDetailData = await response.json();
        setOpen((current) => current?.album.slug === album.slug ? { ...current, album: detail, detail } : current);
      })
      .catch((error: Error) => {
        setOpen((current) => current?.album.slug === album.slug ? { ...current, error: error.message } : current);
      });
  }, []);

  useEffect(() => {
    const onOpenAlbum = (event: Event) => {
      const detail = (event as CustomEvent<{ slug?: string; album?: CatalogAlbum }>).detail;
      if (!detail?.slug) return;
      const existing = detail.album ?? albums.find((item) => item.slug === detail.slug);
      if (existing) {
        openAlbum(existing);
        return;
      }
      fetch(`/api/albums/${encodeURIComponent(detail.slug)}`, { cache: "no-store" })
        .then(async (response) => {
          if (!response.ok) return;
          const loaded: AlbumDetailData = await response.json();
          setOpen({ album: loaded, detail: loaded, error: null, returnSlug: null });
        })
        .catch(() => {});
    };
    window.addEventListener(openAlbumEvent, onOpenAlbum);
    return () => window.removeEventListener(openAlbumEvent, onOpenAlbum);
  }, [albums, openAlbum]);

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

  async function loadMore() {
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
      setData({ ...next, albums: [...albums, ...next.albums.filter(({ id }) => !seen.has(id))] });
    } catch {
      if (!signal.aborted) setFailure({ key, message: "More records didn't load. Try again." });
    } finally {
      if (moreRequest.current === controller) {
        moreRequest.current = null;
        setLoadingMore(false);
      }
    }
  }

  const filterLinks = {
    onArtist: (slug: string) => { setOpen(null); update({ ...drawerDefaults, q: "", artist: [slug] }); },
    onGenre: (slug: string) => { setOpen(null); update({ ...drawerDefaults, q: "", genre: [slug] }); },
  };
  const openIndex = open ? albums.findIndex(({ id }) => id === open.album.id) : -1;
  const nav = {
    prev: openIndex > 0 ? () => openAlbum(albums[openIndex - 1]) : undefined,
    next: openIndex >= 0 && openIndex < albums.length - 1 ? () => openAlbum(albums[openIndex + 1]) : undefined,
  };

  const searching = isSearching(filters);
  const queued = albums.filter(({ status }) => status === "listen_to").length;
  const chips = activeChips(filters, facets);
  const filterCount = activeFilterCount(filters);
  const previewAlbum = preview === null ? null : albums[preview];
  const error = failure?.key === key ? failure.message : null;

  return (
    <div className="catalog">
      <h1 className="sr-only">The crate</h1>

      <section className="catalog-controls" aria-label="Search and filter the catalog">
        <div className="toolbar">
          <div className="search-box">
            <Search className="search-icon" aria-hidden="true" />
            <input
              ref={searchInput} type="search" className="search-input" value={searchText} maxLength={200}
              placeholder="Search titles, artists, genres" aria-label="Search the catalog" aria-keyshortcuts="/"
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

        {drawerOpen && <FilterDrawer id="catalog-filters" filters={filters} facets={facets} update={update} />}

        <div className="status-strip">
          <p className="result-summary" role="status" aria-live="polite">
            {loading ? "Flipping through the crate…" : (
              <>
                <span className="num">{data.total}</span> {searching ? (data.total === 1 ? "match" : "matches") : (data.total === 1 ? "record" : "records")}
                {searching && queued > 0 && <span className="scope-pill">incl. {queued} queued</span>}
                {!searching && <span className="summary-hint">Search also checks the Listen-to crate</span>}
              </>
            )}
          </p>
          <button type="button" className="ctrl-btn flip-btn" onClick={flipPick} disabled={loading || !data.total}>
            <Dices aria-hidden="true" /> Flip pick
          </button>
          <ActiveChips chips={chips} update={update} />
        </div>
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
        {albums.length < data.total && key === loadedKey && (
          <div className="load-more">
            <button type="button" className="btn-secondary" onClick={loadMore} disabled={loadingMore}>
              {loadingMore ? "Loading…" : `Show more records (${data.total - albums.length} left)`}
            </button>
          </div>
        )}
      </section>

      {previewAlbum && (
        <div className="preview-dock" aria-live="polite">
          <span className="dock-cover"><CoverArt album={previewAlbum} artists={previewAlbum.artists} /></span>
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
          onClose={() => setOpen(null)} returnFocus={() => sleeveButton(open.returnSlug)}
        />
      )}
    </div>
  );
}
