"use client";

import { ArrowUpRight, Headphones, Pause, Play } from "lucide-react";
import Link from "next/link";
import { useCallback, useRef, useState, type ReactNode } from "react";

import { artistLine, CoverArt } from "@/components/public/cover-art";
import { NowPlaying3D } from "@/components/public/now-playing-3d";
import { clockTime, httpsUrl, timeAgo, useClock, useNowPlaying } from "@/components/public/now-playing-store";
import type { NowPlayingData, StatsData } from "@/components/public/types";
import { formatRating } from "@/lib/catalog-filters";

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
    <Link href="/#now-playing" className="np-pill" aria-label={`Now playing: ${title}${artistName ? ` by ${artistName}` : ""}. Open live player`}>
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
    : mode === "embed" ? "Tuned in. Press play in the Spotify player below."
      : mode === "preview" ? "Tuned in to a 30-second preview."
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
      {/* Live region stays mounted so the tune-in result is announced; it is empty until then. */}
      <p className="np-tune-note" role="status">
        {previewFailed ? "The preview couldn’t play." : status}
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

/**
 * The home hero's left and center columns: the WebGL listening room, then what is spinning now,
 * or the last record that spun when Spotify is quiet. `aside` fills the free space beside it.
 */
export function NowPlayingHero({ lastSpun, stats, aside }: { lastSpun: LastSpun; stats: ReactNode; aside: ReactNode }) {
  const { data, receivedAt, checked } = useNowPlaying();
  const now = useClock();
  const track = data?.isPlaying ? data.track : null;
  const listeningMode = data?.isAlbumListening ? "Album listening"
    : data?.shuffleState ? "Shuffled" : data?.contextType === "playlist" ? "Playlist" : "Listening loosely";
  const progress = trackProgress(track, data?.updatedAt ?? null, receivedAt, now);
  const cover = httpsUrl(track?.coverUrl);
  const last = lastSpun?.album;
  const lastRating = last ? formatRating(last.rating) : null;
  const lastSpotify = httpsUrl(last?.spotifyUrl, "open.spotify.com");

  return (
    <section
      id="now-playing" className="home-hero" aria-label="Now playing"
      data-state={track ? "playing" : "idle"} data-loading={!checked || undefined}
    >
      <div className="hh-room">
        <NowPlaying3D
          checked={checked} cover={cover}
          trackKey={track ? JSON.stringify([track.spotifyTrackId, track.title, track.artistName, track.albumTitle]) : null}
          fallback={track ? (
            // eslint-disable-next-line @next/next/no-img-element
            cover ? <img className="cover-img" src={cover} alt="" decoding="async" /> : <span className="np-fallback-title">{track.albumTitle ?? track.title}</span>
          ) : last ? <CoverArt album={last} artists={last.artists} eager /> : null}
        />
      </div>

      <div className="hh-now">
        <p className="np-live">
          <span className="np-dot" aria-hidden="true" />
          <span>{!checked ? "Checking the turntable" : track ? "Now playing" : lastSpun ? (lastSpun.inProgress ? "Still spinning" : "Last spun") : "Nothing spun yet"}</span>
          {track ? <span className="np-listening-mode">{listeningMode}</span>
            : lastSpun && now ? <time className="np-when" dateTime={lastSpun.listenedAt}>{timeAgo(lastSpun.listenedAt, now)}</time> : null}
        </p>
        {track ? (
          <>
            <h2 className="np-title">{track.title}</h2>
            <p className="np-sub">
              {track.artistName && <b>{track.artistName}</b>}
              {track.artistName && track.albumTitle && <span className="np-sep" aria-hidden="true">/</span>}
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
        ) : last ? (
          <>
            <span className="np-last-cover"><CoverArt album={last} artists={last.artists} eager sizes="72px" /></span>
            <h2 className="np-title">
              {lastSpun.inProgress ? last.title : <Link href={`/albums/${last.slug}`}>{last.title}</Link>}
            </h2>
            <p className="np-sub">
              <b>{artistLine(last.artists)}</b>
              {lastRating && <><span className="np-sep" aria-hidden="true">/</span><span className="num">{lastRating}<small>/100</small></span></>}
            </p>
            <div className="np-actions">
              {!lastSpun.inProgress && <Link className="btn-primary" href={`/albums/${last.slug}`}>Read the review</Link>}
              {lastSpotify && (
                <a className="btn-secondary" href={lastSpotify} target="_blank" rel="noopener noreferrer">
                  Open in Spotify <ArrowUpRight aria-hidden="true" />
                </a>
              )}
            </div>
          </>
        ) : (
          <h2 className="np-title">The turntable is quiet</h2>
        )}
        {stats}
      </div>

      {aside}
    </section>
  );
}
