import type { CSSProperties } from "react";

import { artistLine, CoverArt } from "@/components/public/cover-art";
import { isTouchPrimary } from "@/components/public/theme";
import { formatRating } from "@/lib/catalog-filters";
import type { RecapAlbum } from "./recap-model";

export function FinaleRack({
  albums,
  activeAudioSlug,
  isPlaying,
  tappedSlug,
  auditionAlbum,
  openInCrate,
  onSleeveTap,
}: {
  albums: RecapAlbum[];
  activeAudioSlug: string | null;
  isPlaying: boolean;
  tappedSlug: string | null;
  auditionAlbum: (album: RecapAlbum) => void;
  openInCrate: (album: RecapAlbum) => void;
  onSleeveTap: (album: RecapAlbum) => void;
}) {
  return (
    <ul className="rc-rack" aria-label="Audition records from this session">
      {albums.map((album, idx) => {
        const active = activeAudioSlug === album.slug;
        const playing = active && isPlaying;
        const tapped = tappedSlug === album.slug;
        const score = formatRating(album.rating);
        return (
          <li
            key={album.id}
            className="rc-rack-item"
            style={{ "--rc-stagger": `${idx * 45}ms` } as CSSProperties}
            data-active={active || undefined}
            data-tapped={tapped || undefined}
          >
            <button
              type="button"
              className="rc-rack-sleeve-btn"
              onMouseEnter={() => { if (!isTouchPrimary()) auditionAlbum(album); }}
              onFocus={() => { if (!isTouchPrimary()) auditionAlbum(album); }}
              onClick={() => onSleeveTap(album)}
              aria-label={`${album.title} by ${artistLine(album.artists)}${album.previewUrl ? ". Preview available. Open in crate" : ". Cover only. Open in crate"}`}
            >
              <span className="rc-rack-vinyl" aria-hidden="true" />
              <span className="rc-rack-cover">
                <CoverArt album={album} artists={album.artists} sizes="180px" eager />
                {playing && (
                  <span className="rc-rack-eq" aria-hidden="true">
                    <i /><i /><i />
                  </span>
                )}
              </span>
              <span className="rc-rack-meta">
                <span className="rc-rack-title">{album.title}</span>
                <span className="rc-rack-sub">
                  <span className="rc-rack-artist">{artistLine(album.artists)}</span>
                  {score && <span className="rc-rack-score num">{score}</span>}
                </span>
                {!album.previewUrl && <span className="rc-cover-only">Cover only</span>}
              </span>
            </button>
            {tapped && (
              <button
                type="button"
                className="rc-rack-open-chip"
                onClick={(event) => { event.stopPropagation(); openInCrate(album); }}
              >
                Open in crate
              </button>
            )}
          </li>
        );
      })}
    </ul>
  );
}
