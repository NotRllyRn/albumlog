"use client";

import { Star } from "lucide-react";
import { memo, useSyncExternalStore, type CSSProperties } from "react";

import { CoverArt, VinylDisc, artistLine } from "@/components/public/cover-art";
import type { CatalogAlbum } from "@/components/public/types";
import { formatRating } from "@/lib/catalog-filters";

// Lane counts must match the .crate breakpoints in public.css.
const laneQueries = [
  ["(max-width: 639px)", 2], ["(max-width: 959px)", 3], ["(max-width: 1199px)", 4], ["(max-width: 1679px)", 5],
] as const;

function readLanes() {
  return laneQueries.find(([query]) => window.matchMedia(query).matches)?.[1] ?? 7;
}

function subscribeLanes(listener: () => void) {
  const lists = laneQueries.map(([query]) => window.matchMedia(query));
  for (const list of lists) list.addEventListener("change", listener);
  return () => lists.forEach((list) => list.removeEventListener("change", listener));
}

/** Current lane count; layout itself is pure CSS so server HTML is already correct at every width. */
export function useLaneCount() {
  return useSyncExternalStore(subscribeLanes, readLanes, () => 7);
}

export function statusLabel(album: CatalogAlbum) {
  return album.status === "listen_to" ? "Queued" : album.status === "pending_review" ? "Pending review" : null;
}

type SleeveState = "lifted" | "picked" | "pushed" | undefined;

const Sleeve = memo(function Sleeve({ album, index, state, front, eager, onLift, onActivate, onBlur }: {
  album: CatalogAlbum;
  index: number;
  state: SleeveState;
  /** Front-most sleeve of its lane: fully exposed, so the art stays clean and the title sits below it. */
  front: boolean;
  eager: boolean;
  onLift: (index: number, source: "pointer" | "focus") => void;
  onActivate: (index: number, target: HTMLButtonElement) => void;
  onBlur: (index: number) => void;
}) {
  const status = statusLabel(album);
  const rating = formatRating(album.rating);
  const artists = artistLine(album.artists);
  return (
    <div className="sleeve-slot" data-state={state} data-front={front || undefined} data-queued={album.status === "listen_to" || undefined}>
      <button
        type="button" className="sleeve" data-album-slug={album.slug}
        aria-label={`${album.title} by ${artists}${album.releaseYear ? `, ${album.releaseYear}` : ""}${status ? ` (${status})` : rating ? `, rated ${rating} out of 100` : ""}`}
        onPointerEnter={(event) => event.pointerType === "mouse" && onLift(index, "pointer")}
        onFocus={() => onLift(index, "focus")}
        onBlur={() => onBlur(index)}
        onClick={(event) => onActivate(index, event.currentTarget)}
      >
        <VinylDisc album={album} className="sleeve-vinyl" loadLabel={state === "lifted" || state === "picked"} />
        <span className="sleeve-jacket">
          <CoverArt
            album={album}
            artists={album.artists}
            eager={eager}
            sizes="(max-width: 639px) 44vw, (max-width: 1199px) 22vw, 190px"
            thumbWidth={320}
          />
          <span className="sleeve-spine">
            <span className="spine-title">{album.title}</span>
            {album.status === "listen_to" ? <span className="spine-stamp queued">Queued</span>
              : album.status === "pending_review" ? <span className="spine-dot" title="Pending review" role="img" aria-label="Pending review" />
              : rating && (
                <span className="spine-rating">
                  {album.favorite && <Star aria-hidden="true" fill="currentColor" />}{rating}/100
                </span>
              )}
          </span>
          <span className="sleeve-caption">
            <span className="caption-title">{album.title}</span>
            <span className="caption-artist">{artists}{album.releaseYear ? ` · ${album.releaseYear}` : ""}</span>
          </span>
        </span>
      </button>
      {front && (
        <span className="sleeve-foot" aria-hidden="true">
          <span className="foot-title">{album.title}</span>
          <span className="foot-artist">{artists}</span>
        </span>
      )}
    </div>
  );
});

export function Crate({ albums, lifted, picked, onLift, onActivate, onBlur, onLeave }: {
  albums: CatalogAlbum[];
  lifted: number | null;
  picked: boolean;
  onLift: (index: number, source: "pointer" | "focus") => void;
  onActivate: (index: number, target: HTMLButtonElement) => void;
  onBlur: (index: number) => void;
  onLeave: () => void;
}) {
  const lanes = useLaneCount();
  const frontFrom = albums.length - lanes;
  const stateOf = (index: number): SleeveState => {
    if (lifted === null) return undefined;
    if (index === lifted) return picked ? "picked" : "lifted";
    // Sleeves in front of the lifted one (same lane, later row) slide down to reveal it.
    return index > lifted && index % lanes === lifted % lanes ? "pushed" : undefined;
  };

  return (
    <div className="crate" onPointerLeave={(event) => event.pointerType === "mouse" && onLeave()}>
      <div className="crate-lanes" aria-hidden="true">
        {Array.from({ length: 7 }, (_, lane) => (
          // Each lane is only as tall as its own stack, so shorter lanes don't leave empty crate below them.
          <div key={lane} className="crate-lane" style={{ "--rows": Math.ceil(Math.max(0, albums.length - lane) / lanes) } as CSSProperties} />
        ))}
      </div>
      <div className="crate-grid">
        {albums.map((album, index) => (
          <Sleeve
            key={album.id} album={album} index={index} state={stateOf(index)} front={index >= frontFrom} eager={index < 5}
            onLift={onLift} onActivate={onActivate} onBlur={onBlur}
          />
        ))}
      </div>
    </div>
  );
}
