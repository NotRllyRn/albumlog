"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";

import { AlbumDialog } from "@/components/public/album-dialog";
import type { AlbumDetailData, CatalogAlbum, SimilarAlbumMatch } from "@/components/public/types";

export type SheetSeed = Pick<CatalogAlbum, "id" | "slug" | "title" | "status" | "rating" | "coverPath" | "coverUrl"> & {
  releaseType?: string;
  releaseYear?: number | null;
  favorite?: boolean;
  artists?: { id: string; slug: string; name: string }[];
};

function toCatalogAlbum(seed: SheetSeed): CatalogAlbum {
  return {
    id: seed.id,
    slug: seed.slug,
    title: seed.title,
    sortTitle: null,
    status: seed.status,
    rating: seed.rating,
    favorite: seed.favorite ?? false,
    releaseType: (seed.releaseType as CatalogAlbum["releaseType"]) ?? "album",
    releaseDate: null,
    releaseYear: seed.releaseYear ?? null,
    explicit: false,
    unreleased: false,
    totalTracks: null,
    lengthMs: null,
    coverUrl: seed.coverUrl,
    coverPath: seed.coverPath,
    spotifyId: null,
    spotifyUrl: null,
    lastfmUrl: null,
    lastfmListeners: null,
    lastfmPlaycount: null,
    deezerFans: null,
    listenCount: 0,
    firstListenedAt: null,
    lastListenedAt: null,
    artists: (seed.artists ?? []).map((a) => ({ ...a, imageUrl: null, imagePath: null, role: "primary" })),
    genres: [],
  };
}

function AlbumSheetSession({ seed, onClose, onGraph }: {
  seed: SheetSeed;
  onClose: () => void;
  onGraph?: (slug: string) => void;
}) {
  const router = useRouter();
  const [stack, setStack] = useState<{ album: CatalogAlbum; detail: AlbumDetailData | null }[]>([]);
  const [current, setCurrent] = useState<{
    album: CatalogAlbum;
    detail: AlbumDetailData | null;
    error: string | null;
  }>(() => ({ album: toCatalogAlbum(seed), detail: null, error: null }));
  const requestRef = useRef<AbortController | null>(null);

  const fetchDetail = useCallback((slug: string) => {
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    fetch(`/api/albums/${encodeURIComponent(slug)}`, { cache: "no-store", signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error(res.status === 404 ? "This record is no longer in the crate." : "Couldn’t load album details.");
        const detail = (await res.json()) as AlbumDetailData;
        if (!controller.signal.aborted) {
          setCurrent((prev) => (prev.album.slug === slug ? { ...prev, album: detail, detail } : prev));
        }
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) {
          const message = err instanceof Error ? err.message : "Couldn’t load album details.";
          setCurrent((prev) => (prev.album.slug === slug ? { ...prev, error: message } : prev));
        }
      });
  }, []);

  useEffect(() => {
    fetchDetail(seed.slug);
    return () => requestRef.current?.abort();
  }, [seed.slug, fetchDetail]);

  const onSelectSimilar = useCallback((match: SimilarAlbumMatch) => {
    setStack((prev) => [...prev.slice(-14), { album: current.album, detail: current.detail }]);
    const nextAlbum = toCatalogAlbum({
      id: match.id,
      slug: match.slug,
      title: match.title,
      status: match.status,
      rating: match.rating,
      releaseType: match.releaseType,
      coverPath: match.coverPath,
      coverUrl: match.coverUrl,
      artists: match.artists,
    });
    setCurrent({ album: nextAlbum, detail: null, error: null });
    fetchDetail(match.slug);
  }, [current, fetchDetail]);

  const backTarget = stack.at(-1);
  const back = backTarget
    ? {
        label: backTarget.album.title,
        onClick: () => {
          requestRef.current?.abort();
          setStack((prev) => prev.slice(0, -1));
          setCurrent({ album: backTarget.album, detail: backTarget.detail, error: null });
          if (!backTarget.detail) fetchDetail(backTarget.album.slug);
        },
      }
    : undefined;

  return (
    <AlbumDialog
      key="in-context-album-dialog"
      album={current.album}
      detail={current.detail}
      error={current.error}
      links={{
        onArtist: (slug) => {
          onClose();
          router.push(`/?artist=${encodeURIComponent(slug)}`);
        },
        onGenre: (slug) => {
          onClose();
          router.push(`/?genre=${encodeURIComponent(slug)}`);
        },
        onGraph,
      }}
      nav={{}}
      back={back}
      onSelectAlbum={onSelectSimilar}
      onClose={onClose}
      returnFocus={() => null}
    />
  );
}

/**
 * Reusable in-context AlbumDialog host for /listen-to, /stats, /graph, /artists, and /genres
 * so inspecting a record keeps the user's scroll position, filters, and map viewport intact.
 */
export function AlbumSheetHost({
  seed,
  onClose,
  onGraph,
}: {
  seed: SheetSeed | null;
  onClose: () => void;
  onGraph?: (slug: string) => void;
}) {
  if (!seed) return null;
  return <AlbumSheetSession key={seed.slug} seed={seed} onClose={onClose} onGraph={onGraph} />;
}
