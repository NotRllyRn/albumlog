"use client";

import { ArrowLeft, Check, ChevronLeft, ChevronRight, Compass, Disc3, ExternalLink, Heart, Link2, Pause, Play, SkipBack, SkipForward, Star, X } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import Markdown from "react-markdown";

import { CoverArt, VinylDisc } from "@/components/public/cover-art";
import { LikeButton } from "@/components/public/like-button";
import { SimilarShelf } from "@/components/public/similar-shelf";
import { SiteMuteButton, useSiteAudio, useSiteAudioSnapshot } from "@/components/public/site-audio";
import { useReducedMotion } from "@/components/public/theme";
import type { AlbumDetailData, CatalogAlbum, SimilarAlbumMatch } from "@/components/public/types";
import { formatDate, formatDuration, formatRating, releaseTypeLabels } from "@/lib/catalog-filters";
import { albumPreviewQueue, firstAlbumPreview, isAudioPlaying, type AudioClip } from "@/lib/site-audio";
import { formatTrackSlot, groupTracksForDisplay, hasVinylSides } from "@/lib/vinyl-sides";

const auditionPrefix = "similar:";
const hoverIntentMs = 130;
const switchIntentMs = 30;
const restoreGraceMs = 240;

const restSheen = { x: 32, y: 26 };

/** 3D tilt sleeve. The rAF loop only runs while the sleeve is easing toward its target, then stops. */
function SleeveStage({ album, pulled, playing }: { album: CatalogAlbum; pulled: boolean; playing: boolean }) {
  const scene = useRef<HTMLDivElement>(null);
  const rig = useRef<HTMLDivElement>(null);
  const motion = useRef({
    tx: 0, ty: 0, x: 0, y: 0,
    tgx: restSheen.x, tgy: restSheen.y, gx: restSheen.x, gy: restSheen.y,
    frame: 0,
  });
  const reduced = useReducedMotion();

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
    m.gx += (m.tgx - m.gx) * 0.14;
    m.gy += (m.tgy - m.gy) * 0.14;
    const settled =
      Math.abs(m.tx - m.x) < 0.05 &&
      Math.abs(m.ty - m.y) < 0.05 &&
      Math.abs(m.tgx - m.gx) < 0.2 &&
      Math.abs(m.tgy - m.gy) < 0.2;
    if (settled) {
      m.x = m.tx;
      m.y = m.ty;
      m.gx = m.tgx;
      m.gy = m.tgy;
    }
    paint();
    m.frame = settled ? 0 : requestAnimationFrame(step);
  }

  function aim(clientX: number, clientY: number) {
    if (reduced || !scene.current) return;
    const rect = scene.current.getBoundingClientRect();
    const nx = Math.max(-1, Math.min(1, ((clientX - rect.left) / rect.width) * 2 - 1));
    const ny = Math.max(-1, Math.min(1, ((clientY - rect.top) / rect.height) * 2 - 1));
    Object.assign(motion.current, { tx: -ny * 14, ty: nx * 16, tgx: 50 + nx * 35, tgy: 50 + ny * 35 });
    if (!motion.current.frame) motion.current.frame = requestAnimationFrame(step);
  }

  function rest() {
    Object.assign(motion.current, { tx: 0, ty: 0, tgx: restSheen.x, tgy: restSheen.y });
    if (!reduced && !motion.current.frame) motion.current.frame = requestAnimationFrame(step);
  }

  return (
    <div
      ref={scene} className="tilt-scene" data-pulled={pulled || undefined} data-playing={playing || undefined} data-static={reduced || undefined}
      onPointerMove={(event) => aim(event.clientX, event.clientY)}
      onPointerDown={(event) => {
        if (event.pointerType !== "mouse") event.currentTarget.setPointerCapture(event.pointerId);
        aim(event.clientX, event.clientY);
      }}
      onPointerUp={rest} onPointerLeave={rest} onPointerCancel={rest}
    >
      <div ref={rig} className="tilt-rig">
        <VinylDisc album={album} className="stage-vinyl" loadLabel />
        <div className="tilt-card">
          <CoverArt album={album} artists={album.artists} sizes="(max-width: 639px) 220px, 320px" thumbWidth={480} eager />
          <div className="tilt-sheen" />
        </div>
      </div>
    </div>
  );
}

function formatListen(iso: string) {
  const time = new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "UTC" });
  return { day: formatDate(iso), time };
}

const sourceLabels: Record<string, string> = {
  spotify: "Spotify",
  vinyl: "Vinyl",
  manual: "Logged by hand",
  wordpress_import: "Archive import",
};

/** Two-column fact sheet, then any status badges. Empty facts drop out. */
function Facts({ album, detail, totalMs }: {
  album: CatalogAlbum;
  detail: AlbumDetailData | null;
  totalMs: number | null | undefined;
}) {
  const listenedOnVinyl = Boolean(
    detail?.listenEvents.some((event) => event.source === "vinyl") ||
    detail?.vinylPressing ||
    (detail?.tracks && hasVinylSides(detail.tracks)),
  );
  const pressingSummary = detail?.vinylPressing
    ? [
      detail.vinylPressing.label || detail.recordLabel,
      detail.vinylPressing.year ? String(detail.vinylPressing.year) : null,
      detail.vinylPressing.country,
    ].filter(Boolean).join(" · ")
    : "";
  const facts = [
    ["Format", releaseTypeLabels[album.releaseType] ?? album.releaseType],
    ["Released", formatDate(album.releaseDate) || (album.releaseYear ? String(album.releaseYear) : "")],
    ["Length", formatDuration(totalMs)],
    ["Spins", album.listenCount ? String(album.listenCount) : ""],
    ...(pressingSummary ? [["Pressing", pressingSummary]] : []),
  ].filter(([, value]) => value);
  const badges = [
    listenedOnVinyl && (
      <span key="vinyl" className="meta-badge vinyl" title={detail?.vinylPressing?.format ?? "Listened on vinyl"}>
        <Disc3 size={12} aria-hidden="true" /> On vinyl
      </span>
    ),
    album.status === "pending_review" && <span key="pending" className="meta-badge pending">Pending review</span>,
    album.unreleased && <span key="unreleased" className="meta-badge">Unreleased</span>,
    album.explicit && <span key="explicit" className="meta-badge explicit">Explicit</span>,
  ].filter(Boolean);
  return (
    <>
      {facts.length > 0 && (
        <dl className="facts">
          {facts.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
        </dl>
      )}
      {badges.length > 0 && <div className="meta-line">{badges}</div>}
    </>
  );
}

function CopyLinkButton({ slug }: { slug: string }) {
  const [message, setMessage] = useState("");
  const timer = useRef(0);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  async function copyLink() {
    const url = new URL(`/?album=${encodeURIComponent(slug)}`, window.location.origin).toString();
    try {
      await navigator.clipboard.writeText(url);
      setMessage("Link copied");
    } catch {
      setMessage("Copy failed");
    }
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setMessage(""), 1800);
  }

  return (
    <button type="button" className="bar-btn" onClick={copyLink} aria-label="Copy link to album">
      {message === "Link copied" ? <Check aria-hidden="true" /> : <Link2 aria-hidden="true" />}
      <span className="bar-btn-label" aria-hidden="true">{message || "Copy link"}</span>
      <span className="sr-only" role="status">{message}</span>
    </button>
  );
}

function Section({ title, meta, children }: { title: string; meta?: ReactNode; children: ReactNode }) {
  return (
    <section className="detail-section">
      <h3 className="section-heading"><span className="section-label">{title}</span>{meta && <span className="section-meta">{meta}</span>}</h3>
      {children}
    </section>
  );
}

function formatSec(seconds: number) {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const whole = Math.floor(seconds);
  const mins = Math.floor(whole / 60);
  const secs = String(whole % 60).padStart(2, "0");
  return `${mins}:${secs}`;
}

function PreviewDeckBar({
  tracks,
  queue,
  owner,
}: {
  tracks: AlbumDetailData["tracks"];
  queue: ReturnType<typeof albumPreviewQueue>;
  owner: string;
}) {
  const controller = useSiteAudio();
  const audio = useSiteAudioSnapshot();
  const [timing, setTiming] = useState({ currentTime: 0, duration: 30 });
  const isOwner = audio.owner === owner && Boolean(audio.clip && !audio.clip.id.startsWith(auditionPrefix));
  const activeClip = isOwner ? audio.clip : null;
  const playing = isOwner && isAudioPlaying(audio.status);
  const currentIdx = activeClip ? queue.findIndex((c) => c.id === activeClip.id) : -1;
  const fallbackClip = firstAlbumPreview(queue);
  const shownClip = currentIdx >= 0 ? queue[currentIdx] : fallbackClip;
  const shownTrack = shownClip ? tracks.find((t) => t.id === shownClip.id) : null;

  useEffect(() => {
    if (!playing) return;
    const tick = () => {
      const next = controller.getPlaybackTiming(owner);
      if (next) setTiming({ currentTime: next.currentTime, duration: next.duration || 30 });
    };
    tick();
    const id = window.setInterval(tick, 200);
    return () => window.clearInterval(id);
  }, [controller, owner, playing, activeClip?.id]);

  if (!queue.length || !shownClip) return null;

  const duration = timing.duration > 0 ? timing.duration : 30;
  const current = isOwner ? Math.min(timing.currentTime, duration) : 0;
  const pct = duration > 0 ? (current / duration) * 100 : 0;
  const canStep = queue.length > 1;
  const step = (delta: number) => {
    const base = currentIdx >= 0 ? currentIdx : 0;
    const next = queue[(base + delta + queue.length) % queue.length];
    if (next) {
      setTiming({ currentTime: 0, duration: 30 });
      controller.play(owner, next, queue);
    }
  };

  return (
    <div className="detail-deck" role="region" aria-label="Album preview player" data-playing={playing || undefined}>
      <button
        type="button"
        className="deck-play-btn"
        aria-label={playing ? `Pause ${shownTrack?.title ?? "preview"}` : `Play ${shownTrack?.title ?? "preview"}`}
        onClick={() => (playing ? controller.pause(owner) : controller.play(owner, shownClip, queue))}
      >
        {playing ? <Pause size={14} aria-hidden="true" /> : <Play size={14} aria-hidden="true" />}
      </button>
      {canStep && (
        <div className="deck-step-group">
          <button type="button" className="deck-step-btn" aria-label="Previous preview track" onClick={() => step(-1)}>
            <SkipBack size={13} aria-hidden="true" />
          </button>
          <button type="button" className="deck-step-btn" aria-label="Next preview track" onClick={() => step(1)}>
            <SkipForward size={13} aria-hidden="true" />
          </button>
        </div>
      )}
      <div className="deck-main">
        <div className="deck-meta">
          <span className="deck-track-title">{shownTrack?.title ?? "30s preview"}</span>
          <span className="deck-time num">
            {audio.owner === owner && audio.status === "blocked" ? "Tap play to listen"
              : audio.owner === owner && audio.status === "error" ? "Preview unavailable"
              : `${formatSec(current)} / ${formatSec(duration)}`}
          </span>
        </div>
        <input
          type="range"
          className="deck-scrub"
          min={0}
          max={duration}
          step={0.1}
          value={current}
          aria-label="Seek preview"
          aria-valuetext={`${formatSec(current)} of ${formatSec(duration)}`}
          style={{ "--fill": `${pct}%` } as React.CSSProperties}
          onKeyDown={(event) => event.stopPropagation()}
          onChange={(event) => {
            const val = Number(event.target.value);
            setTiming((prev) => ({ ...prev, currentTime: val }));
            if (!isOwner) controller.play(owner, shownClip, queue);
            controller.seek(owner, val);
          }}
        />
      </div>
    </div>
  );
}

function Tracklist({ tracks, queue, owner }: { tracks: AlbumDetailData["tracks"]; queue: AudioClip[]; owner: string }) {
  const controller = useSiteAudio();
  const audio = useSiteAudioSnapshot();
  const selected = audio.owner === owner ? audio.clip?.id : null;
  const failed = audio.owner === owner && audio.status === "error";
  const previews = new Map(queue.map((clip) => [clip.id, clip]));
  const groups = groupTracksForDisplay(tracks);
  const vinylLayout = hasVinylSides(tracks);

  return <>{groups.map((group) => (
    <div key={group.key}>
      {group.label && (
        <p className={group.isVinylSide ? "disc-label side-label" : "disc-label"}>
          {group.label}
        </p>
      )}
      <ol className="tracklist" data-previews={queue.length ? true : undefined} data-vinyl={vinylLayout || undefined}>
        {group.tracks.map((track) => {
          const clip = previews.get(track.id);
          const active = selected === track.id;
          const playing = active && isAudioPlaying(audio.status);
          return (
            <li key={track.id} className="track">
              {queue.length > 0 && (clip ? (
                <button type="button" className="track-preview" data-active={active || undefined}
                  onClick={() => playing ? controller.pause(owner) : controller.play(owner, clip, queue)}
                  aria-label={`${playing ? "Pause" : "Play"} preview of ${track.title}`}>
                  {playing ? <Pause size={14} aria-hidden="true" /> : <Play size={14} aria-hidden="true" />}
                </button>
              ) : <span />)}
              <span className="track-num">{formatTrackSlot(track)}</span>
              <span className="track-name">
                {track.title}
                {track.explicit && <span className="track-explicit" title="Explicit">E</span>}
              </span>
              <span className="track-icons">
                {track.spotifyLiked && (
                  <span className="track-heart" role="img" aria-label="Liked on Spotify" title="Liked on Spotify">
                    <Heart size={13} fill="currentColor" aria-hidden="true" />
                  </span>
                )}
                {track.highlight && (
                  <span className="track-star" role="img" aria-label="Highlighted track" title="Highlighted track">
                    <Star size={13} fill="currentColor" aria-hidden="true" />
                  </span>
                )}
              </span>
              <span className="track-dur">{formatDuration(track.durationMs)}</span>
            </li>
          );
        })}
      </ol>
    </div>
  ))}
    <p className={failed ? "section-meta" : "sr-only"} role="status">{failed && "The preview couldn’t play."}</p>
  </>;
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
  /** Inside the similarity graph sheet, focus the album directly on the active canvas. */
  onGraph?: (slug: string) => void;
};

function FilterLink({ slug, kind, onPick, children, className }: {
  slug: string; kind: "artist" | "genre"; onPick?: (slug: string) => void; children: ReactNode; className: string;
}) {
  if (onPick) return <button type="button" className={className} onClick={() => onPick(slug)}>{children}</button>;
  return <Link className={className} href={`/?${kind}=${encodeURIComponent(slug)}`}>{children}</Link>;
}

export function AlbumDetail({ album, detail, titleId, links = {}, nav, back, onClose, onNavigate, onSelectAlbum }: {
  album: CatalogAlbum;
  detail: AlbumDetailData | null;
  titleId: string;
  links?: DetailLinks;
  nav?: { prev?: () => void; next?: () => void };
  back?: { label: string; onClick: () => void };
  onClose?: () => void;
  onNavigate?: () => void;
  onSelectAlbum?: (album: SimilarAlbumMatch) => void;
}) {
  const rating = formatRating(album.rating);
  const totalMs = detail?.tracks.reduce((sum, track) => sum + (track.durationMs ?? 0), 0) || album.lengthMs;
  // Pulled state belongs to one album; the controls stay mounted across Next/Previous so focus
  // (and with it the dialog's arrow keys) survives the swap.
  const [pulledId, setPulledId] = useState<string | null>(null);
  const pulled = pulledId === album.id;
  const fallbackOwner = useId();
  const owner = onClose ? "album-modal" : fallbackOwner;
  const controller = useSiteAudio();
  const audio = useSiteAudioSnapshot();
  const tracks = detail?.tracks;
  const queue = useMemo(() => albumPreviewQueue(tracks ?? []), [tracks]);
  const queueRef = useRef(queue);
  const prevAlbumIdRef = useRef<string | null>(null);
  const autoplayedIdRef = useRef<string | null>(null);
  const hoveredPlayableIdRef = useRef<string | null>(null);
  const resumeMainRef = useRef<{ clip: AudioClip | null; shouldResume: boolean; time: number } | null>(null);
  const intentTimer = useRef<number>(0);
  const restoreTimer = useRef<number>(0);
  const pointerArmedRef = useRef(true);
  const armOriginRef = useRef<{ x: number; y: number } | null>(null);

  const hasAlbumUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(album.id);
  const showSimilar = Boolean((onClose || onSelectAlbum) && hasAlbumUuid);
  const [similarRetry, setSimilarRetry] = useState(0);
  const [similarState, setSimilarState] = useState<{
    albumId: string;
    retry: number;
    matches: SimilarAlbumMatch[];
    error: boolean;
  } | null>(null);
  const similarLoading = showSimilar && (similarState?.albumId !== album.id || similarState.retry !== similarRetry);
  const similarError = showSimilar && similarState?.albumId === album.id && similarState.retry === similarRetry && similarState.error;
  const similarMatches = showSimilar && similarState?.albumId === album.id && similarState.retry === similarRetry ? similarState.matches : [];
  const hasSimilarSection = similarLoading || similarError || similarMatches.length > 0;

  useEffect(() => {
    queueRef.current = queue;
  }, [queue]);

  useEffect(() => {
    controller.claim(owner);
    return () => {
      window.clearTimeout(intentTimer.current);
      window.clearTimeout(restoreTimer.current);
      intentTimer.current = 0;
      restoreTimer.current = 0;
      hoveredPlayableIdRef.current = null;
      resumeMainRef.current = null;
      controller.release(owner);
    };
  }, [controller, owner]);

  useEffect(() => {
    if (prevAlbumIdRef.current === null) {
      prevAlbumIdRef.current = album.id;
      return;
    }
    if (prevAlbumIdRef.current === album.id) return;
    prevAlbumIdRef.current = album.id;
    autoplayedIdRef.current = null;
    window.clearTimeout(intentTimer.current);
    window.clearTimeout(restoreTimer.current);
    intentTimer.current = 0;
    restoreTimer.current = 0;
    hoveredPlayableIdRef.current = null;
    resumeMainRef.current = null;
    pointerArmedRef.current = false;
    armOriginRef.current = null;

    // Keep an already-auditioning clip for this exact album playing uninterrupted; otherwise fade out the old record.
    const snap = controller.getSnapshot();
    const isHandover = snap.owner === owner && snap.clip?.id === `${auditionPrefix}${album.id}`;
    if (!isHandover && snap.owner === owner && snap.clip) {
      controller.fadeOut(owner, 180, { keepOwner: true });
    }
  }, [album.id, controller, owner]);

  useEffect(() => {
    if (!detail || detail.id !== album.id || autoplayedIdRef.current === album.id) return;
    autoplayedIdRef.current = album.id;
    const start = firstAlbumPreview(queue);
    const current = controller.getSnapshot();
    if (current.owner !== owner) return;

    if (current.clip?.id === `${auditionPrefix}${album.id}`) {
      const matched = queue.find((clip) => clip.url === current.clip?.url);
      if (matched && controller.adopt(owner, matched, queue)) return;
      if (start) controller.crossfade(owner, start, { durationMs: 300, playlist: queue });
      else controller.fadeOut(owner, 220, { keepOwner: true });
      return;
    }

    if (current.clip?.id.startsWith(auditionPrefix) && !controller.isFadingOut(owner)) {
      if (start && !resumeMainRef.current?.clip) {
        resumeMainRef.current = { clip: start, shouldResume: true, time: 0 };
      }
      return;
    }

    if (start) {
      if (controller.isFadingOut(owner)) controller.crossfade(owner, start, { durationMs: 260, playlist: queue });
      else controller.play(owner, start, queue);
    }
  }, [album.id, controller, detail, owner, queue]);

  useEffect(() => {
    if (!showSimilar) return;
    const abort = new AbortController();
    fetch(`/api/similarity/${encodeURIComponent(album.id)}?limit=4`, { signal: abort.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const body = (await response.json()) as { matches?: SimilarAlbumMatch[] };
        return Array.isArray(body.matches) ? body.matches.slice(0, 4) : [];
      })
      .then((matches) => {
        if (!abort.signal.aborted) setSimilarState({ albumId: album.id, retry: similarRetry, matches, error: false });
      })
      .catch(() => {
        if (!abort.signal.aborted) setSimilarState({ albumId: album.id, retry: similarRetry, matches: [], error: true });
      });
    return () => abort.abort();
  }, [album.id, showSimilar, similarRetry]);

  const restoreMainOrFade = useCallback(() => {
    const saved = resumeMainRef.current;
    resumeMainRef.current = null;
    const snap = controller.getSnapshot();
    if (snap.owner !== owner || !snap.clip?.id.startsWith(auditionPrefix)) return;
    if (saved?.shouldResume && saved.clip) {
      controller.crossfade(owner, saved.clip, { durationMs: 400, playlist: queueRef.current, startTime: saved.time });
    } else {
      controller.fadeOut(owner, 260, { keepOwner: true });
    }
  }, [controller, owner]);

  const scheduleRestore = useCallback(() => {
    window.clearTimeout(restoreTimer.current);
    restoreTimer.current = window.setTimeout(() => {
      restoreTimer.current = 0;
      if (hoveredPlayableIdRef.current !== null) return;
      restoreMainOrFade();
    }, restoreGraceMs);
  }, [restoreMainOrFade]);

  const startAudition = useCallback((
    match: SimilarAlbumMatch,
    options?: { immediate?: boolean; source?: "pointer" | "keyboard" | "touch" },
  ) => {
    window.clearTimeout(intentTimer.current);
    intentTimer.current = 0;

    if (!match.previewUrl) {
      // Moving onto a silent card must never cancel a pending restore timer from the previous playable card.
      hoveredPlayableIdRef.current = null;
      const snap = controller.getSnapshot();
      if (!restoreTimer.current && snap.owner === owner && snap.clip?.id.startsWith(auditionPrefix)) {
        scheduleRestore();
      }
      return;
    }

    window.clearTimeout(restoreTimer.current);
    restoreTimer.current = 0;
    hoveredPlayableIdRef.current = options?.source === "touch" ? null : match.id;

    const snap = controller.getSnapshot();
    const alreadyAuditioning = snap.owner === owner && Boolean(snap.clip?.id.startsWith(auditionPrefix));
    if (alreadyAuditioning && snap.clip?.id === `${auditionPrefix}${match.id}` && isAudioPlaying(snap.status)) {
      return;
    }

    const previewUrl = match.previewUrl;
    const run = () => {
      if (options?.source !== "touch" && hoveredPlayableIdRef.current !== match.id) return;
      const current = controller.getSnapshot();
      const auditioningNow = current.owner === owner && Boolean(current.clip?.id.startsWith(auditionPrefix));
      if (!auditioningNow) {
        const isMain = current.owner === owner && Boolean(current.clip);
        const time = isMain ? (controller.getCurrentTime(owner) ?? 0) : 0;
        resumeMainRef.current = {
          clip: isMain ? current.clip : null,
          shouldResume: Boolean(isMain && isAudioPlaying(current.status)),
          time,
        };
      }
      const clip: AudioClip = { id: `${auditionPrefix}${match.id}`, url: previewUrl };
      controller.crossfade(owner, clip, {
        durationMs: options?.source === "touch" ? 260 : 320,
        playlist: [clip],
        preloadUrl: null,
      });
    };

    const delay = options?.immediate ? 0 : alreadyAuditioning ? switchIntentMs : hoverIntentMs;
    if (delay === 0) {
      run();
    } else {
      intentTimer.current = window.setTimeout(() => {
        intentTimer.current = 0;
        run();
      }, delay);
    }
  }, [controller, owner, scheduleRestore]);

  const stopAudition = useCallback((matchId: string) => {
    if (hoveredPlayableIdRef.current === matchId) {
      hoveredPlayableIdRef.current = null;
      window.clearTimeout(intentTimer.current);
      intentTimer.current = 0;
    }
    scheduleRestore();
  }, [scheduleRestore]);

  const toggleTouchAudition = useCallback((match: SimilarAlbumMatch) => {
    window.clearTimeout(intentTimer.current);
    window.clearTimeout(restoreTimer.current);
    intentTimer.current = 0;
    restoreTimer.current = 0;
    hoveredPlayableIdRef.current = null;

    const snap = controller.getSnapshot();
    if (snap.owner === owner && snap.clip?.id === `${auditionPrefix}${match.id}` && isAudioPlaying(snap.status)) {
      restoreMainOrFade();
      return;
    }
    startAudition(match, { immediate: true, source: "touch" });
  }, [controller, owner, restoreMainOrFade, startAudition]);

  const enableBlockedAudio = useCallback(() => {
    const snap = controller.getSnapshot();
    if (snap.owner !== owner || !snap.clip) return;
    const playlist = snap.clip.id.startsWith(auditionPrefix) ? [snap.clip] : queueRef.current;
    controller.play(owner, snap.clip, playlist);
  }, [controller, owner]);

  const selectSimilar = useCallback((match: SimilarAlbumMatch) => {
    window.clearTimeout(intentTimer.current);
    window.clearTimeout(restoreTimer.current);
    intentTimer.current = 0;
    restoreTimer.current = 0;
    hoveredPlayableIdRef.current = null;
    resumeMainRef.current = null;
    pointerArmedRef.current = false;
    armOriginRef.current = null;
    onSelectAlbum?.(match);
  }, [onSelectAlbum]);

  const retrySimilar = useCallback(() => {
    setSimilarRetry((count) => count + 1);
  }, []);

  const activeAuditionId = audio.owner === owner && audio.clip?.id.startsWith(auditionPrefix)
    ? audio.clip.id.slice(auditionPrefix.length)
    : null;
  const auditionStatus = activeAuditionId ? audio.status : null;
  const isMainPlaying = audio.owner === owner && !activeAuditionId && !audio.muted && isAudioPlaying(audio.status);

  return (
    <div className="detail-stack" data-has-similar={hasSimilarSection || undefined}>
      <div className="detail-sheet">
        <div className="detail-stage">
          <SleeveStage key={album.id} album={album} pulled={pulled} playing={isMainPlaying} />
          <div className="stage-controls">
            {nav && (
              <button type="button" className="stage-btn" onClick={nav.prev} disabled={!nav.prev} aria-label="Previous album">
                <ChevronLeft aria-hidden="true" />
              </button>
            )}
            <button type="button" className="stage-btn pull-btn" aria-pressed={pulled} onClick={() => setPulledId(pulled ? null : album.id)}>
              <Disc3 aria-hidden="true" /> {pulled ? "Tuck vinyl" : "Pull vinyl"}
            </button>
            {nav && (
              <button type="button" className="stage-btn" onClick={nav.next} disabled={!nav.next} aria-label="Next album">
                <ChevronRight aria-hidden="true" />
              </button>
            )}
          </div>
        </div>

        <div className="detail-card">
          {onClose && (
            <div className="detail-bar">
              {back && (
                <button
                  type="button"
                  className="bar-btn detail-bar-back"
                  onClick={back.onClick}
                  title={`Back to ${back.label}`}
                  aria-label={`Back to ${back.label}`}
                >
                  <ArrowLeft aria-hidden="true" />
                  <span className="bar-btn-label" aria-hidden="true">Back</span>
                </button>
              )}
              <SiteMuteButton className="bar-btn" />
              <CopyLinkButton key={album.slug} slug={album.slug} />
              <button type="button" className="bar-btn close-btn" onClick={onClose} aria-label="Close album">
                <X aria-hidden="true" />
              </button>
            </div>
          )}
          <div className="detail-chrome">
            <header className="detail-head">
              <div className="detail-heading">
                <h2 id={titleId} className="detail-title">{album.title}</h2>
                <p className="detail-artists">
                  {album.artists.map((artist, index) => (
                    <span key={artist.id}>
                      {index > 0 && <span className="artist-sep">, </span>}
                      <FilterLink slug={artist.slug} kind="artist" onPick={links.onArtist} className="artist-link">{artist.name}</FilterLink>
                    </span>
                  ))}
                </p>
              </div>
              <div className="rating-block">
                {album.status === "in_progress" ? <span className="rating-note pending">In progress</span>
                  : album.status === "listen_to" ? <span className="rating-note queued">Queued to hear</span>
                  : rating ? <><span className="rating-value num">{rating}</span><span className="rating-scale">/100</span></>
                    : <span className="rating-note pending">Not scored yet</span>}
              </div>
            </header>

            <div className="detail-actions">
              {album.spotifyUrl?.startsWith("https://") && (
                <a className="btn-secondary" href={album.spotifyUrl} target="_blank" rel="noopener noreferrer">
                  Open in Spotify <ExternalLink aria-hidden="true" />
                </a>
              )}
              {album.status !== "in_progress" && (links.onGraph ? (
                <button type="button" className="btn-secondary" onClick={() => links.onGraph!(album.slug)}>
                  <Compass aria-hidden="true" /> On graph
                </button>
              ) : (
                <Link className="btn-secondary" href={`/graph?album=${encodeURIComponent(album.slug)}`} onClick={onNavigate ?? onClose}>
                  <Compass aria-hidden="true" /> On graph
                </Link>
              ))}
              {album.status !== "in_progress" && (detail
                ? <LikeButton key={album.id} targetType="album" targetId={album.id} liked={detail.visitorLiked} count={detail.likeCount} />
                : <span className="like-btn is-placeholder" aria-hidden="true" />)}
              {album.favorite && <span className="fav-badge"><Star aria-hidden="true" fill="currentColor" /> Favorite</span>}
              {album.genres.length > 0 && (
                <div className="genre-row" aria-label="Genres" role="group">
                  {album.genres.map((genre) => (
                    <FilterLink key={genre.id} slug={genre.slug} kind="genre" onPick={links.onGenre} className="genre-pill">
                      {genre.name}
                    </FilterLink>
                  ))}
                </div>
              )}
            </div>

            <Facts album={album} detail={detail} totalMs={totalMs} />
            {detail && queue.length > 0 && <PreviewDeckBar tracks={detail.tracks} queue={queue} owner={owner} />}
          </div>

          <div className="detail-content-wrap">
            <div key={album.id} className="detail-body">
              {!detail ? (
                <div className="detail-loading" aria-busy="true" aria-live="polite">
                  <span className="sr-only">Loading album details</span>
                  <div className="skeleton-line" /><div className="skeleton-line" /><div className="skeleton-line short" />
                </div>
              ) : (
                <div className="detail-columns">
                  <div className="detail-col">
                    {album.status !== "in_progress" && <Section title="Review">
                      {album.status === "listen_to" ? (
                        <p className="callout queued">In the Listen-to crate. No spin yet, so no review.</p>
                      ) : detail.reviewBody?.trim() ? (
                        <div className="review-text"><Markdown skipHtml>{detail.reviewBody}</Markdown></div>
                      ) : (
                        <p className="callout pending">Listened, review still being written.</p>
                      )}
                    </Section>}
                    {detail.notes?.trim() && <Section title="Notes"><p className="notes-box">{detail.notes}</p></Section>}
                    {detail.listenEvents.length > 0 && (
                      <Section title="Listen history" meta={`${detail.listenEvents.length} ${detail.listenEvents.length === 1 ? "spin" : "spins"}`}>
                        <History key={album.id} events={detail.listenEvents} />
                      </Section>
                    )}
                  </div>
                  {detail.tracks.length > 0 && (
                    <div className="detail-col">
                      <Section title="Tracklist" meta={`${detail.tracks.length} tracks, ${formatDuration(totalMs)}`}>
                        <Tracklist tracks={detail.tracks} queue={queue} owner={owner} />
                      </Section>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {showSimilar && (
        <SimilarShelf
          matches={similarMatches}
          loading={similarLoading}
          error={similarError}
          onRetry={retrySimilar}
          auditionId={activeAuditionId}
          auditionStatus={auditionStatus}
          muted={audio.muted}
          pointerArmedRef={pointerArmedRef}
          armOriginRef={armOriginRef}
          onAuditionStart={startAudition}
          onAuditionEnd={stopAudition}
          onToggleTouchAudition={toggleTouchAudition}
          onEnableAudio={enableBlockedAudio}
          onSelect={selectSimilar}
        />
      )}
    </div>
  );
}
