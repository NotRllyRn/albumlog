"use client";

import { ChevronLeft, ChevronRight, Disc3, ExternalLink, Star, X } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState, type ReactNode } from "react";
import Markdown from "react-markdown";

import { CoverArt, VinylDisc } from "@/components/public/cover-art";
import { LikeButton } from "@/components/public/like-button";
import { useReducedMotion } from "@/components/public/theme";
import type { AlbumDetailData, CatalogAlbum } from "@/components/public/types";
import { formatDuration, formatRating, releaseTypeLabels } from "@/lib/catalog-filters";

const restSheen = { x: 32, y: 26 };

/** 3D tilt sleeve. The rAF loop only runs while the sleeve is easing toward its target, then stops. */
function SleeveStage({ album }: { album: CatalogAlbum }) {
  const scene = useRef<HTMLDivElement>(null);
  const rig = useRef<HTMLDivElement>(null);
  const motion = useRef({ tx: 0, ty: 0, x: 0, y: 0, gx: restSheen.x, gy: restSheen.y, frame: 0 });
  const reduced = useReducedMotion();
  const [pulled, setPulled] = useState(false);
  const [pulledFor, setPulledFor] = useState(album.id);

  if (pulledFor !== album.id) {
    setPulledFor(album.id);
    setPulled(false);
  }

  useEffect(() => {
    const m = motion.current;
    return () => cancelAnimationFrame(m.frame);
  }, []);

  function paint() {
    const m = motion.current;
    rig.current?.style.setProperty("transform", `rotateX(${m.x.toFixed(2)}deg) rotateY(${m.y.toFixed(2)}deg)`);
    scene.current?.style.setProperty("--gx", `${m.gx.toFixed(1)}%`);
    scene.current?.style.setProperty("--gy", `${m.gy.toFixed(1)}%`);
  }

  function step() {
    const m = motion.current;
    m.x += (m.tx - m.x) * 0.14;
    m.y += (m.ty - m.y) * 0.14;
    const settled = Math.abs(m.tx - m.x) < 0.05 && Math.abs(m.ty - m.y) < 0.05;
    if (settled) {
      m.x = m.tx;
      m.y = m.ty;
    }
    paint();
    m.frame = settled ? 0 : requestAnimationFrame(step);
  }

  function aim(clientX: number, clientY: number) {
    if (reduced || !scene.current) return;
    const rect = scene.current.getBoundingClientRect();
    const nx = Math.max(-1, Math.min(1, ((clientX - rect.left) / rect.width) * 2 - 1));
    const ny = Math.max(-1, Math.min(1, ((clientY - rect.top) / rect.height) * 2 - 1));
    Object.assign(motion.current, { tx: -ny * 14, ty: nx * 16, gx: 50 + nx * 35, gy: 50 + ny * 35 });
    if (!motion.current.frame) motion.current.frame = requestAnimationFrame(step);
  }

  function rest() {
    Object.assign(motion.current, { tx: 0, ty: 0, gx: restSheen.x, gy: restSheen.y });
    if (!reduced && !motion.current.frame) motion.current.frame = requestAnimationFrame(step);
  }

  return (
    <>
      <div
        ref={scene} className="tilt-scene" data-pulled={pulled || undefined} data-static={reduced || undefined}
        onPointerMove={(event) => aim(event.clientX, event.clientY)}
        onPointerDown={(event) => {
          if (event.pointerType !== "mouse") event.currentTarget.setPointerCapture(event.pointerId);
          aim(event.clientX, event.clientY);
        }}
        onPointerUp={rest} onPointerLeave={rest} onPointerCancel={rest}
      >
        <div ref={rig} className="tilt-rig">
          <VinylDisc album={album} className="stage-vinyl" />
          <div className="tilt-card">
            <CoverArt album={album} artists={album.artists} eager />
            <div className="tilt-sheen" />
          </div>
        </div>
      </div>
      <button type="button" className="stage-btn pull-btn" aria-pressed={pulled} onClick={() => setPulled(!pulled)}>
        <Disc3 aria-hidden="true" /> {pulled ? "Tuck vinyl" : "Pull vinyl"}
      </button>
    </>
  );
}

function formatListen(iso: string) {
  const date = new Date(iso);
  return {
    day: date.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }),
    time: date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "UTC" }),
  };
}

const sourceLabels: Record<string, string> = { spotify: "Spotify", manual: "Logged by hand", wordpress_import: "Archive import" };

function StatusBadges({ album }: { album: CatalogAlbum }) {
  return (
    <div className="badge-row">
      <span className="meta-badge">{releaseTypeLabels[album.releaseType] ?? album.releaseType}</span>
      {album.releaseYear && <span className="meta-badge mono">{album.releaseYear}</span>}
      {album.status === "pending_review" && <span className="meta-badge pending">Pending review</span>}
      {album.status === "listen_to" && <span className="meta-badge queued">Queued</span>}
      {album.unreleased && <span className="meta-badge">Unreleased</span>}
      {album.explicit && <span className="meta-badge explicit" title="Explicit">E</span>}
    </div>
  );
}

function Section({ title, meta, children }: { title: string; meta?: ReactNode; children: ReactNode }) {
  return (
    <section className="detail-section">
      <h3 className="section-heading">{title}{meta && <span className="section-meta">{meta}</span>}</h3>
      {children}
    </section>
  );
}

function Tracklist({ tracks }: { tracks: AlbumDetailData["tracks"] }) {
  const discs = Map.groupBy(tracks, (track) => track.discNumber);
  return [...discs].map(([disc, discTracks]) => (
    <div key={disc}>
      {discs.size > 1 && <p className="disc-label">Disc {disc}</p>}
      <ol className="tracklist">
        {discTracks.map((track) => (
          <li key={track.id} className="track" data-highlight={track.highlight || undefined}>
            <span className="track-num">{track.trackNumber}</span>
            <span className="track-name">
              {track.title}
              {track.explicit && <span className="track-explicit" title="Explicit">E</span>}
            </span>
            {track.highlight && <span className="track-tag">Highlight</span>}
            <span className="track-dur">{formatDuration(track.durationMs)}</span>
          </li>
        ))}
      </ol>
    </div>
  ));
}

function History({ events }: { events: AlbumDetailData["listenEvents"] }) {
  const [showAll, setShowAll] = useState(false);
  const shown = showAll ? events : events.slice(0, 8);
  return (
    <>
      <ol className="history">
        {shown.map((event) => {
          const { day, time } = formatListen(event.listenedAt);
          return (
            <li key={event.id} className="history-item">
              <span className="history-label">
                {sourceLabels[event.source] ?? event.source}
                {event.totalTracks ? <span className="history-tracks"> · {event.tracksPlayed}/{event.totalTracks} tracks</span> : null}
              </span>
              <time className="history-time" dateTime={event.listenedAt}>{day} · {time} UTC</time>
            </li>
          );
        })}
      </ol>
      {events.length > shown.length && (
        <button type="button" className="text-btn" onClick={() => setShowAll(true)}>
          Show all {events.length} listens
        </button>
      )}
    </>
  );
}

export type DetailLinks = {
  /** In the catalog dialog these filter the crate in place; on the album page they link back to it. */
  onArtist?: (slug: string) => void;
  onGenre?: (slug: string) => void;
};

function FilterLink({ slug, kind, onPick, children, className }: {
  slug: string; kind: "artist" | "genre"; onPick?: (slug: string) => void; children: ReactNode; className: string;
}) {
  if (onPick) return <button type="button" className={className} onClick={() => onPick(slug)}>{children}</button>;
  return <Link className={className} href={`/?${kind}=${encodeURIComponent(slug)}`}>{children}</Link>;
}

export function AlbumDetail({ album, detail, titleId, links = {}, nav, onClose }: {
  album: CatalogAlbum;
  detail: AlbumDetailData | null;
  titleId: string;
  links?: DetailLinks;
  nav?: { prev?: () => void; next?: () => void };
  onClose?: () => void;
}) {
  const rating = formatRating(album.rating);
  const totalMs = detail?.tracks.reduce((sum, track) => sum + (track.durationMs ?? 0), 0) || album.lengthMs;

  return (
    <div className="detail-sheet">
      <div className="detail-stage">
        {nav && (
          <div className="stage-top">
            <button type="button" className="stage-btn" onClick={nav.prev} disabled={!nav.prev} aria-label="Previous album">
              <ChevronLeft aria-hidden="true" />
            </button>
            <button type="button" className="stage-btn" onClick={nav.next} disabled={!nav.next} aria-label="Next album">
              <ChevronRight aria-hidden="true" />
            </button>
          </div>
        )}
        <SleeveStage album={album} />
        <div className="stage-metrics">
          <div className="rating-block">
            {album.status === "listen_to" ? <span className="rating-note queued">Queued to hear</span>
              : rating ? <><span className="rating-value">{rating}</span><span className="rating-scale">/10</span></>
                : <span className="rating-note pending">Pending review</span>}
          </div>
          <div className="stage-actions">
            {album.favorite && (
              <span className="fav-badge"><Star aria-hidden="true" fill="currentColor" /> Favorite</span>
            )}
            {detail
              ? <LikeButton albumId={album.id} liked={detail.visitorLiked} count={detail.likeCount} />
              : <span className="like-btn is-placeholder" aria-hidden="true" />}
          </div>
        </div>
      </div>

      <div className="detail-body">
        <div className="detail-head">
          <StatusBadges album={album} />
          {onClose && (
            <button type="button" className="icon-btn close-btn" onClick={onClose} aria-label="Close album">
              <X aria-hidden="true" />
            </button>
          )}
        </div>
        <h2 id={titleId} className="detail-title">{album.title}</h2>
        <p className="detail-artists">
          {album.artists.map((artist, index) => (
            <span key={artist.id}>
              {index > 0 && <span className="artist-sep">, </span>}
              <FilterLink slug={artist.slug} kind="artist" onPick={links.onArtist} className="artist-link">{artist.name}</FilterLink>
            </span>
          ))}
        </p>
        {album.genres.length > 0 && (
          <div className="genre-row">
            {album.genres.map((genre) => (
              <FilterLink key={genre.id} slug={genre.slug} kind="genre" onPick={links.onGenre} className="genre-pill">
                {genre.name}
              </FilterLink>
            ))}
          </div>
        )}
        <dl className="detail-facts">
          <div><dt>Released</dt><dd>{album.releaseDate || album.releaseYear || "—"}</dd></div>
          <div><dt>Tracks</dt><dd>{album.totalTracks ?? "—"}</dd></div>
          <div><dt>Length</dt><dd>{formatDuration(totalMs) || "—"}</dd></div>
          <div><dt>Listens</dt><dd>{album.listenCount}</dd></div>
        </dl>
        {album.spotifyUrl?.startsWith("https://") && (
          <a className="text-btn external" href={album.spotifyUrl} target="_blank" rel="noopener noreferrer">
            Open in Spotify <ExternalLink aria-hidden="true" />
          </a>
        )}

        {!detail ? (
          <div className="detail-loading" aria-busy="true" aria-live="polite">
            <span className="sr-only">Loading album details</span>
            <div className="skeleton-line" /><div className="skeleton-line" /><div className="skeleton-line short" />
          </div>
        ) : (
          <>
            <Section title="Review">
              {album.status === "listen_to" ? (
                <p className="callout queued">In the Listen-to crate. No spin yet, so no review.</p>
              ) : detail.reviewBody?.trim() ? (
                <div className="review-text"><Markdown skipHtml>{detail.reviewBody}</Markdown></div>
              ) : (
                <p className="callout pending">Listened, review still being written.</p>
              )}
            </Section>
            {detail.notes?.trim() && <Section title="Notes"><p className="notes-box">{detail.notes}</p></Section>}
            {detail.tracks.length > 0 && (
              <Section title="Tracklist" meta={`${detail.tracks.length} tracks · ${formatDuration(totalMs)}`}>
                <Tracklist tracks={detail.tracks} />
              </Section>
            )}
            {detail.listenEvents.length > 0 && (
              <Section title="Listen history" meta={`${detail.listenEvents.length} ${detail.listenEvents.length === 1 ? "spin" : "spins"}`}>
                <History key={album.id} events={detail.listenEvents} />
              </Section>
            )}
          </>
        )}
      </div>
    </div>
  );
}
