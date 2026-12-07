"use client";

import { ArrowUpRight, Headphones, Pause, Play } from "lucide-react";
import Link from "next/link";
import { useCallback, useRef, useState, type CSSProperties } from "react";

import { albumHue, CoverArt } from "@/components/public/cover-art";
import { NowPlaying3D } from "@/components/public/now-playing-3d";
import { clockTime, httpsUrl, timeAgo, useClock, useNowPlaying } from "@/components/public/now-playing-store";
import type { NowPlayingData, StatsData } from "@/components/public/types";

type Track = NonNullable<NowPlayingData["track"]>;
export type LastSpun = {
  album: NonNullable<StatsData["recentEvents"][number]["album"]>;
  listenedAt: string;
  inProgress?: boolean;
} | null;

const playbackTtlMs = 90_000;
const spotifyId = /^[A-Za-z0-9]{22}$/;

/** Header pill: shows only while Spotify is actively playing, otherwise renders nothing. */
export function NowPlayingPill() {
  const { data } = useNowPlaying();
  if (!data?.isPlaying || !data.track) return null;
  const { title, artistName } = data.track;
  return (
    <Link href="/stats" className="np-pill" aria-label={`Now playing: ${title}${artistName ? ` by ${artistName}` : ""}. Open live player`}>
      <span className="np-pill-dot" aria-hidden="true" />
      <span className="np-pill-live">Live</span>
      <span className="np-pill-track">{title}</span>
    </Link>
  );
}

function trackProgress(track: Track | null, updatedAt: string | null, receivedAt: number, now: number) {
  if (!track || !track.durationMs || track.durationMs < 0 || !now) return null;
  const base = (updatedAt ? Date.parse(updatedAt) : NaN) || receivedAt;
  // Clamp elapsed time to the server's freshness window so clock skew can't run the bar away.
  const elapsed = Math.min(Math.max(0, now - base), playbackTtlMs);
  const position = Math.min(track.durationMs, Math.max(0, track.positionMs ?? 0) + elapsed);
  return { position, duration: track.durationMs, ratio: position / track.durationMs };
}

function SleepyCat() {
  return (
    <div className="np-cat" aria-hidden="true">
      <svg viewBox="0 0 200 170">
        <ellipse cx="102" cy="148" rx="80" ry="12" fill="rgb(0 0 0 / 0.3)" />
        <g className="np-cat-breathe">
          <path d="M38 118 C30 74 72 50 112 54 C158 58 182 92 172 128 C166 146 140 152 104 150 C70 149 42 142 38 118Z" fill="var(--cat)" />
          <path d="M112 60 C118 74 116 86 108 96 M136 66 C142 82 140 96 130 108 M156 82 C160 96 156 110 148 120" fill="none" stroke="var(--cat-2)" strokeWidth="5" strokeLinecap="round" opacity=".7" />
          <path d="M170 124 C176 150 140 160 104 158 C82 157 66 152 58 144" fill="none" stroke="var(--cat)" strokeWidth="15" strokeLinecap="round" />
          <g className="np-cat-tail"><path d="M70 150 C62 148 56 144 52 138" fill="none" stroke="var(--cat-2)" strokeWidth="15" strokeLinecap="round" /></g>
          <path d="M30 96 L34 62 L54 80 Z" fill="var(--cat)" />
          <path d="M76 82 L90 52 L96 88 Z" fill="var(--cat)" />
          <path d="M36 70 L39 78 L47 80 Z" fill="var(--cat-belly)" opacity=".8" />
          <path d="M88 62 L86 76 L92 82 Z" fill="var(--cat-belly)" opacity=".8" />
          <ellipse cx="62" cy="108" rx="36" ry="31" fill="var(--cat)" />
          <path d="M52 82 L56 94 M62 80 L62 93 M72 82 L68 94" stroke="var(--cat-2)" strokeWidth="3.2" strokeLinecap="round" opacity=".75" />
          <ellipse cx="62" cy="124" rx="20" ry="12" fill="var(--cat-belly)" />
          <path d="M42 108 Q48 114 54 108 M70 108 Q76 114 82 108" fill="none" stroke="#3a2618" strokeWidth="2.6" strokeLinecap="round" />
          <path d="M58 118 L66 118 L62 122 Z" fill="#c56b62" />
          <path d="M62 122 Q58 127 54 125 M62 122 Q66 127 70 125" fill="none" stroke="#3a2618" strokeWidth="1.6" strokeLinecap="round" />
          <ellipse cx="40" cy="120" rx="6" ry="3.5" fill="#e79a8c" opacity=".5" />
          <ellipse cx="84" cy="120" rx="6" ry="3.5" fill="#e79a8c" opacity=".5" />
          <ellipse cx="48" cy="140" rx="12" ry="7" fill="var(--cat-belly)" />
          <ellipse cx="74" cy="141" rx="12" ry="7" fill="var(--cat-belly)" />
        </g>
      </svg>
      <span className="np-zz">z</span><span className="np-zz">z</span><span className="np-zz">Z</span>
    </div>
  );
}

function Turntable({ cover, hue, playing }: { cover: string | null; hue: number; playing: boolean }) {
  const label = cover ? { backgroundImage: `url("${cover.replace(/["\\\n]/g, encodeURIComponent)}")` } : undefined;
  return (
    <div className="np-deck" aria-hidden="true" style={{ "--hue": hue } as CSSProperties}>
      <div className="np-platter">
        <div className="np-disc"><div className="np-label" style={label} /></div>
        <div className="np-spindle" />
      </div>
      <div className="np-arm">
        <svg viewBox="0 0 100 220">
          <circle cx="76" cy="30" r="17" fill="var(--deck-2)" stroke="var(--line-strong)" />
          <circle cx="76" cy="30" r="9" fill="var(--ink-3)" />
          <g className="np-arm-g">
            <path d="M76 30 L76 150 Q76 172 58 186" fill="none" stroke="var(--arm)" strokeWidth="5" strokeLinecap="round" />
            <rect x="46" y="180" width="18" height="26" rx="3" transform="rotate(40 55 193)" fill="var(--ink)" />
          </g>
          <rect x="90" y="118" width="5" height="40" rx="2" fill="var(--ink-3)" opacity=".5" />
        </svg>
      </div>
      <div className="np-controls"><i /><i /><span className="np-led" /></div>
      <div className="np-rpm num"><b>33</b> 45</div>
      {!playing && <SleepyCat />}
    </div>
  );
}

type TuneMode = "embed" | "preview" | "unavailable";

function TuneIn({ track }: { track: Track }) {
  const trackId = track.spotifyTrackId?.length === 22 && spotifyId.test(track.spotifyTrackId) ? track.spotifyTrackId : null;
  const preview = httpsUrl(track.previewUrl);
  const openUrl = httpsUrl(track.spotifyUrl, "open.spotify.com");
  const mode: TuneMode = trackId ? "embed" : preview ? "preview" : "unavailable";
  // The parent keys this by track, so a new track resets Tune In and the listener opts in again.
  const [tuned, setTuned] = useState(false);
  const [previewPlaying, setPreviewPlaying] = useState(false);
  const audio = useRef<HTMLAudioElement>(null);

  const [previewFailed, setPreviewFailed] = useState(false);
  const attachAudio = useCallback((element: HTMLAudioElement | null) => {
    if (!element) return;
    audio.current = element;
    return () => {
      element.pause();
      audio.current = null;
    };
  }, []);

  const togglePreview = () => {
    const element = audio.current;
    if (!element) return;
    if (element.paused) {
      setPreviewFailed(false);
      void element.play().catch((error: unknown) => {
        if (!(error instanceof DOMException && error.name === "AbortError")) setPreviewFailed(true);
      });
    }
    else element.pause();
  };

  const tuneIn = () => {
    setTuned(true);
    if (mode === "preview") togglePreview();
  };

  const status = !tuned ? null
    : mode === "embed" ? "Tuned in · Spotify player below, press play"
      : mode === "preview" ? "Tuned in · 30-second preview"
        : "Tune-in isn't available for this track";

  return (
    <div className="np-tune">
      <div className="np-actions">
        {mode === "unavailable" && !tuned ? null : (
          <button
            type="button" className="btn-primary np-tune-btn" onClick={tuned && mode === "preview" ? togglePreview : tuneIn}
            aria-pressed={tuned} disabled={tuned && mode === "embed"}
          >
            {tuned && mode === "preview" ? (previewPlaying ? <Pause aria-hidden="true" /> : <Play aria-hidden="true" />) : <Headphones aria-hidden="true" />}
            {tuned ? (mode === "preview" ? (previewPlaying ? "Pause preview" : "Play preview") : "Tuned in") : "Tune in"}
          </button>
        )}
        {openUrl && (
          <a className="btn-secondary" href={openUrl} target="_blank" rel="noopener noreferrer">
            Open in Spotify <ArrowUpRight aria-hidden="true" />
          </a>
        )}
        {track.albumSlug && <Link className="text-btn np-notes" href={`/albums/${track.albumSlug}`}>Album notes</Link>}
      </div>
      <p className="np-tune-note mono" role="status">
        {previewFailed ? "The preview couldn’t play." : status ?? (mode === "embed" ? "No login needed. Opens a Spotify player for this track."
          : mode === "preview" ? "No login needed. Plays a 30-second preview."
            : "No player or preview for this track.")}
        {tuned && <span className="np-source" data-mode={mode}>{mode === "embed" ? "Spotify embed" : mode === "preview" ? "Preview" : "Unavailable"}</span>}
      </p>
      {preview && (
        <audio
          ref={attachAudio} src={preview} preload="none" onPlay={() => setPreviewPlaying(true)}
          onPause={() => setPreviewPlaying(false)} onEnded={() => setPreviewPlaying(false)}
          onError={() => setPreviewFailed(true)}
        />
      )}
      {tuned && mode === "embed" && (
        <div className="np-embed">
          <iframe
            title={`Spotify player: ${track.title}`} src={`https://open.spotify.com/embed/${track.type}/${trackId}`}
            width="100%" height="152" loading="lazy" allow="autoplay; encrypted-media; fullscreen; picture-in-picture"
          />
          {preview && (
            <button type="button" className="text-btn np-alt" onClick={togglePreview}>
              {previewPlaying ? "Pause" : "No Spotify? Play"} the 30-second preview
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function NowPlayingHero({ lastSpun }: { lastSpun: LastSpun }) {
  const { data, receivedAt, checked } = useNowPlaying();
  const now = useClock();
  const track = data?.isPlaying ? data.track : null;
  const listeningMode = data?.isAlbumListening ? "Album listening"
    : data?.shuffleState ? "Shuffled" : data?.contextType === "playlist" ? "Playlist" : "Listening loosely";
  const progress = trackProgress(track, data?.updatedAt ?? null, receivedAt, now);
  const loading = !checked;
  const cover = httpsUrl(track?.coverUrl);
  const hue = albumHue(track?.albumTitle ?? track?.title ?? "idle");

  return (
    <section className="np-stage" data-state={track ? "playing" : "idle"} data-loading={loading || undefined} aria-label="Now playing">
      <NowPlaying3D checked={checked} trackKey={track ? JSON.stringify([track.spotifyTrackId, track.title, track.artistName, track.albumTitle]) : null} cover={cover}>
        <div className="np-scene">
          <div className="np-holder">
            <div className="np-sleeve-slot">
              {track ? (
                <div className="np-sleeve" style={{ "--hue": hue } as CSSProperties}>
                  {cover
                    // eslint-disable-next-line @next/next/no-img-element
                    ? <img src={cover} alt={track.albumTitle ? `${track.albumTitle} cover` : ""} decoding="async" />
                    : <span className="np-sleeve-fallback">{track.albumTitle ?? track.title}</span>}
                </div>
              ) : lastSpun ? (
                <div className="np-sleeve np-sleeve-last">
                  <CoverArt album={lastSpun.album} artists={lastSpun.album.artists} eager />
                </div>
              ) : <div className="np-sleeve-empty" aria-hidden="true" />}
            </div>
            <div className="np-ledge" aria-hidden="true" />
            <div className="np-legs" aria-hidden="true"><i /><i /></div>
            <span className="np-holder-cap mono">{track ? "Now spinning" : lastSpun ? "Last spun" : "Shelf empty"}</span>
          </div>
          <Turntable cover={cover} hue={hue} playing={Boolean(track)} />
        </div>
      </NowPlaying3D>

      <div className="np-info">
        <p className="np-live mono">
          <span className="np-dot" aria-hidden="true" />
          {loading ? "Checking the turntable…" : track ? "Live from Spotify" : data ? "Spotify · nothing playing" : "Spotify status unavailable"}
          {track && <span className="np-listening-mode">{listeningMode}</span>}
        </p>
        {track ? (
          <>
            <h2 className="np-title">{track.title}</h2>
            <p className="np-sub">
              {track.artistName && <b>{track.artistName}</b>}
              {track.artistName && track.albumTitle && <span className="dot">·</span>}
              {track.albumTitle && <span>{track.albumTitle}</span>}
            </p>
            {progress && (
              <div className="np-progress">
                <div
                  className="np-bar" role="progressbar" aria-label="Track progress" aria-valuemin={0}
                  aria-valuemax={Math.round(progress.duration / 1000)} aria-valuenow={Math.round(progress.position / 1000)}
                  aria-valuetext={`${clockTime(progress.position)} of ${clockTime(progress.duration)}`}
                >
                  <i style={{ width: `${progress.ratio * 100}%` }} />
                </div>
                <div className="np-times num"><span>{clockTime(progress.position)}</span><span>{clockTime(progress.duration)}</span></div>
              </div>
            )}
            <TuneIn key={JSON.stringify([track.type, track.spotifyTrackId, track.title, track.artistName, track.previewUrl])} track={track} />
          </>
        ) : (
          <>
            <h2 className="np-title np-title-idle">Snoozing on music right now.</h2>
            <p className="np-sub">
              {lastSpun ? (
                <>
                  {lastSpun.inProgress ? "In progress " : "Last spun "}
                  {lastSpun.inProgress
                    ? <b>{lastSpun.album.title}</b>
                    : <Link href={`/albums/${lastSpun.album.slug}`}><b>{lastSpun.album.title}</b></Link>}
                  {now ? <> {timeAgo(lastSpun.listenedAt, now)}</> : null}.
                </>
              ) : "No listens logged yet."}
            </p>
            {lastSpun && <div className="np-actions"><a className="btn-secondary" href="#recent-spins">See what played last</a></div>}
          </>
        )}
      </div>
    </section>
  );
}
