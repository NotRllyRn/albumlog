"use client";

import { Star } from "lucide-react";
import { memo, useSyncExternalStore } from "react";

import { CoverArt, VinylDisc, artistLine } from "@/components/public/cover-art";
import type { CatalogAlbum } from "@/components/public/types";
import { formatRating } from "@/lib/catalog-filters";

// Lane counts must match the .crate-grid breakpoints in public.css.
const laneQueries = [["(max-width: 640px)", 3], ["(max-width: 1180px)", 5]] as const;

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

const Sleeve = memo(function Sleeve({ album, index, state, eager, onLift, onActivate, onBlur }: {
  album: CatalogAlbum;
  index: number;
  state: SleeveState;
  eager: boolean;
  onLift: (index: number, source: "pointer" | "focus") => void;
  onActivate: (index: number, target: HTMLButtonElement) => void;
  onBlur: (index: number) => void;
}) {
  const status = statusLabel(album);
  const rating = formatRating(album.rating);
  const artists = artistLine(album.artists);
  return (
    <div className="sleeve-slot" data-state={state} data-queued={album.status === "listen_to" || undefined}>
      <button
        type="button" className="sleeve" data-album-slug={album.slug}
        aria-label={`${album.title} by ${artists}${album.releaseYear ? `, ${album.releaseYear}` : ""}${status ? ` (${status})` : rating ? `, rated ${rating}` : ""}`}
        onPointerEnter={(event) => event.pointerType === "mouse" && onLift(index, "pointer")}
        onFocus={() => onLift(index, "focus")}
        onBlur={() => onBlur(index)}
        onClick={(event) => onActivate(index, event.currentTarget)}
      >
        <VinylDisc album={album} className="sleeve-vinyl" />
        <span className="sleeve-jacket">
          <CoverArt album={album} artists={album.artists} eager={eager} />
          <span className="sleeve-spine">
            <span className="spine-title">{album.title}</span>
            {status ? <span className={`spine-stamp ${album.status === "listen_to" ? "queued" : "pending"}`}>{status}</span>
              : rating && (
                <span className="spine-rating">
                  {album.favorite && <Star aria-hidden="true" fill="currentColor" />}{rating}
                </span>
              )}
          </span>
          <span className="sleeve-caption">
            <span className="caption-title">{album.title}</span>
            <span className="caption-artist">{artists}{album.releaseYear ? ` · ${album.releaseYear}` : ""}</span>
          </span>
        </span>
      </button>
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
  const stateOf = (index: number): SleeveState => {
    if (lifted === null) return undefined;
    if (index === lifted) return picked ? "picked" : "lifted";
    // Sleeves in front of the lifted one (same lane, later row) slide down to reveal it.
    return index > lifted && index % lanes === lifted % lanes ? "pushed" : undefined;
  };

  return (
    <div className="crate" onPointerLeave={(event) => event.pointerType === "mouse" && onLeave()}>
      <div className="crate-lanes" aria-hidden="true">
        {Array.from({ length: 7 }, (_, lane) => <div key={lane} className="crate-lane" />)}
      </div>
      <div className="crate-grid">
        {albums.map((album, index) => (
          <Sleeve
            key={album.id} album={album} index={index} state={stateOf(index)} eager={index < 14}
            onLift={onLift} onActivate={onActivate} onBlur={onBlur}
          />
        ))}
      </div>
    </div>
  );
}
