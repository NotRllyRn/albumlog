import type { CSSProperties } from "react";

import { artistLine, CoverArt, coverSrc } from "@/components/public/cover-art";
import { isTouchPrimary } from "@/components/public/theme";
import { formatRating } from "@/lib/catalog-filters";
import type { RecapAlbum } from "./recap-model";

const RACK_CANTS = [-3.2, 2.4, -1.8, 2.8, -2.2, 1.9] as const;

export function FinaleRack({
  albums,
  activeAudioSlug,
  isPlaying,
  tappedSlug,
  auditionAlbum,
  onSleeveTap,
}: {
  albums: RecapAlbum[];
  activeAudioSlug: string | null;
  isPlaying: boolean;
  tappedSlug: string | null;
  auditionAlbum: (album: RecapAlbum) => void;
  onSleeveTap: (album: RecapAlbum) => void;
}) {
  return (
    <ul className="rc-rack" aria-label="Audition records from this session">
      {albums.map((album, idx) => {
        const active = activeAudioSlug === album.slug;
        const playing = active && isPlaying;
        const tapped = tappedSlug === album.slug;
        const score = formatRating(album.rating);
        const cant = RACK_CANTS[idx % RACK_CANTS.length];
        const labelSrc = coverSrc(album);
        return (
          <li
            key={album.id}
            className="rc-rack-item"
            style={{ "--rc-stagger": `${idx * 45}ms`, "--rc-cant": `${cant}deg` } as CSSProperties}
            data-active={active || undefined}
            data-playing={playing || undefined}
            data-tapped={tapped || undefined}
          >
            <button
              type="button"
              className="rc-rack-sleeve-btn"
              onMouseEnter={() => { if (!isTouchPrimary()) auditionAlbum(album); }}
              onFocus={() => { if (!isTouchPrimary()) auditionAlbum(album); }}
              onClick={() => onSleeveTap(album)}
              aria-label={`${album.title} by ${artistLine(album.artists)}${album.previewUrl ? (tapped ? ". Preview active. Tap again to open notes" : ". Preview available. Open in crate") : ". Cover only. Open in crate"}`}
            >
              <span className="rc-rack-sleeve-wrap">
                <span className="rc-rack-vinyl" aria-hidden="true">
                  {labelSrc && (
                    <span
                      className="rc-rack-vinyl-art"
                      style={{ backgroundImage: `url("${labelSrc.replace(/["\\\n]/g, encodeURIComponent)}")` }}
                    />
                  )}
                </span>
                <span className="rc-rack-cover">
                  <CoverArt album={album} artists={album.artists} sizes="200px" eager />
                  {playing && (
                    <span className="rc-rack-eq" aria-hidden="true">
                      <i /><i /><i />
                    </span>
                  )}
                  {tapped && (
                    <span className="rc-rack-open-badge" aria-hidden="true">
                      Open notes
                    </span>
                  )}
                </span>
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
          </li>
        );
      })}
    </ul>
  );
}
