"use client";

import { ArrowLeft, ArrowRight, Pause, Play, Volume2, VolumeX, X } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";

import { artistLine, CoverArt } from "@/components/public/cover-art";
import { useSiteAudio, useSiteAudioSnapshot } from "@/components/public/site-audio";
import type { RecapData } from "@/components/public/types";

/** Fired by the "Replay recap" button on /stats. */
export const replayRecapEvent = "albumlog:replay-recap";

const lastVisitedKey = "albumlog_last_visited_at";
const introSeenKey = "albumlog_intro_seen";
const checkedKey = "albumlog_recap_checked";
const slideMs = 6500;
const replayDays = 30;

function read(storage: () => Storage, key: string) {
  try { return storage().getItem(key); } catch { return null; }
}
function write(storage: () => Storage, key: string, value: string) {
  try { storage().setItem(key, value); } catch { /* storage blocked: recaps just won't persist */ }
}
const local = () => window.localStorage;
const session = () => window.sessionStorage;

function markVisited() {
  write(local, lastVisitedKey, new Date().toISOString());
  write(local, introSeenKey, "1");
}

async function fetchRecap(signal: AbortSignal, since?: string) {
  const response = await fetch(since ? `/api/recap?since=${encodeURIComponent(since)}` : "/api/recap", { cache: "no-store", signal });
  if (!response.ok) throw new Error(`Recap failed: ${response.status}`);
  return (await response.json()) as RecapData;
}

const integer = new Intl.NumberFormat("en");
const plural = (count: number, word: string) => `${integer.format(count)} ${word}${count === 1 ? "" : "s"}`;

function sinceText(days: number) {
  return days <= 0 ? "earlier today" : days === 1 ? "yesterday" : `${days} days ago`;
}

type Slide = { key: string; tone: string; content: ReactNode; previewUrl?: string | null; previewTrackTitle?: string | null };
type Mode = ({ kind: "intro"; data: RecapData | null } | { kind: "recap"; data: RecapData }) & { replay: boolean };

function introSlides(data: RecapData | null, close: () => void): Slide[] {
  const summary = data?.archiveSummary;
  const genres = summary?.topGenres.slice(0, 4) ?? [];
  const favorite = summary?.favoriteAlbums.find((album) => album.previewUrl);
  return [
    {
      key: "crate", tone: "#a93c26",
      previewUrl: favorite?.previewUrl, previewTrackTitle: favorite?.previewTrackTitle,
      content: (
        <>
          <p className="rc-kicker mono">Welcome to albumlog</p>
          {summary ? <p className="rc-big num rc-rise">{integer.format(summary.totalAlbums)}</p> : <div className="rc-disc rc-rise" />}
          <h2 className="rc-h rc-rise rc-d1">{summary ? <>albums, played <em>front to back</em>.</> : <>A crate of albums, played <em>front to back</em>.</>}</h2>
          <p className="rc-p rc-rise rc-d2">
            Every record is logged from Spotify, rated out of 100, and filed here
            {summary ? ` alongside ${plural(summary.totalArtists, "artist")}` : ""}.
          </p>
        </>
      ),
    },
    {
      key: "sleeves", tone: "#2b2520",
      content: (
        <>
          <p className="rc-kicker mono">01 · The crate</p>
          <div className="rc-sleeves rc-rise" aria-hidden="true"><i /><i /><i /></div>
          <h2 className="rc-h rc-rise rc-d1">Pull a sleeve out of the <em>crate</em>.</h2>
          <p className="rc-p rc-rise rc-d2">Flip through records like a shop bin. Open one to tilt the 3D sleeve, slide out the vinyl, and read the notes.</p>
          <Link href="/" className="rc-link rc-rise rc-d3" onClick={close}>Browse the albums <ArrowRight aria-hidden="true" /></Link>
        </>
      ),
    },
    {
      key: "graph", tone: "#1e3a34",
      content: (
        <>
          <p className="rc-kicker mono">02 · The graph</p>
          <svg className="rc-graph rc-rise" viewBox="0 0 200 120" aria-hidden="true">
            <path d="M30 80 L80 40 L130 70 L170 30 M80 40 L100 100 L130 70" />
            <circle cx="30" cy="80" r="8" /><circle cx="80" cy="40" r="11" /><circle cx="130" cy="70" r="9" />
            <circle cx="170" cy="30" r="7" /><circle cx="100" cy="100" r="6" />
          </svg>
          <h2 className="rc-h rc-rise rc-d1">Follow the <em>sound</em>, not the genre tag.</h2>
          <p className="rc-p rc-rise rc-d2">The similarity graph links albums by how they actually sound and what they share. Start anywhere and wander.</p>
          <Link href="/graph" className="rc-link rc-rise rc-d3" onClick={close}>Open the graph <ArrowRight aria-hidden="true" /></Link>
        </>
      ),
    },
    {
      key: "live", tone: "#14213d",
      content: (
        <>
          <p className="rc-kicker mono">03 · Live</p>
          <div className="rc-disc rc-spin rc-rise" aria-hidden="true" />
          <h2 className="rc-h rc-rise rc-d1">Hear what’s on the <em>turntable</em>.</h2>
          <p className="rc-p rc-rise rc-d2">When something is playing, the Live pill lights up. Tune in from Stats with no login. When nothing is, a cat sleeps on the record.</p>
          <Link href="/stats" className="rc-link rc-rise rc-d3" onClick={close}>See the live player <ArrowRight aria-hidden="true" /></Link>
        </>
      ),
    },
    {
      key: "start", tone: "#a93c26",
      content: (
        <>
          <p className="rc-kicker mono">That’s the tour</p>
          <h2 className="rc-h rc-rise">Start <em>digging</em>.</h2>
          {genres.length > 0 && (
            <>
              <p className="rc-p rc-rise rc-d1">Most-logged genres:</p>
              <ul className="rc-tags rc-rise rc-d2">{genres.map((genre) => <li key={genre.id}>{genre.name}</li>)}</ul>
            </>
          )}
          <div className="rc-ctas rc-rise rc-d3">
            <button type="button" className="rc-cta" onClick={close}>Start digging</button>
            <Link href="/stats" className="rc-cta rc-ghost" onClick={close}>See the stats</Link>
          </div>
        </>
      ),
    },
  ];
}

function recapSlides(data: RecapData, replay: boolean, close: () => void): Slide[] {
  const top = [...data.newAlbums].sort((a, b) => (b.rating ?? -1) - (a.rating ?? -1)).slice(0, 3);
  const opening = data.newAlbums.find((album) => album.previewUrl)
    ?? data.archiveSummary.favoriteAlbums.find((album) => album.previewUrl);
  const featured = top.find((album) => album.previewUrl);
  const lead = replay ? `In the last ${replayDays} days` : `Since you were last here ${sinceText(data.daysSince)}`;
  const slides: Slide[] = [{
    key: "count", tone: "#a93c26",
    previewUrl: opening?.previewUrl, previewTrackTitle: opening?.previewTrackTitle,
    content: (
      <>
        <p className="rc-kicker mono">{lead}</p>
        <p className="rc-big num rc-rise">{integer.format(data.newListenCount)}</p>
        <h2 className="rc-h rc-rise rc-d1">new {data.newListenCount === 1 ? "listen" : "listens"} hit the log.</h2>
        {data.newAlbums.length > 0 && <p className="rc-p rc-rise rc-d2">{plural(data.newAlbums.length, "album")} got their first spin.</p>}
      </>
    ),
  }];
  if (data.topGenre) slides.push({
    key: "genre", tone: "#1e3a34",
    content: (
      <>
        <p className="rc-kicker mono">The mood</p>
        <h2 className="rc-h rc-rise">Mostly <em>{data.topGenre.name}</em>.</h2>
        <p className="rc-p rc-rise rc-d1">{plural(data.topGenre.listenCount, "listen")} in that lane.</p>
        <Link href={`/?genre=${encodeURIComponent(data.topGenre.slug)}`} className="rc-link rc-rise rc-d2" onClick={close}>
          Browse {data.topGenre.name} <ArrowRight aria-hidden="true" />
        </Link>
      </>
    ),
  });
  if (top.length) slides.push({
    key: "top", tone: "#2b2520",
    previewUrl: featured?.previewUrl, previewTrackTitle: featured?.previewTrackTitle,
    content: (
      <>
        <p className="rc-kicker mono">Top-rated new spins</p>
        <ol className="rc-albums">
          {top.map((album, index) => (
            <li key={album.id} className={`rc-rise rc-d${index + 1}`}>
              <Link href={`/albums/${album.slug}`} onClick={close}>
                <span className="rc-cover"><CoverArt album={album} artists={album.artists} sizes="64px" /></span>
                <span className="rc-album-text"><b>{album.title}</b><span>{artistLine(album.artists)}</span></span>
                {album.rating != null && <span className="rc-score num">{album.rating}<small>/100</small></span>}
              </Link>
            </li>
          ))}
        </ol>
      </>
    ),
  });
  slides.push({
    key: "done", tone: "#14213d",
    content: (
      <>
        <p className="rc-kicker mono">You’re caught up</p>
        <h2 className="rc-h rc-rise">Back to the <em>crate</em>.</h2>
        <div className="rc-ctas rc-rise rc-d1">
          <button type="button" className="rc-cta" onClick={close}>Keep browsing</button>
          <Link href="/stats" className="rc-cta rc-ghost" onClick={close}>See full stats</Link>
        </div>
      </>
    ),
  });
  return slides;
}

function Story({ slides, label, replay, onClose }: { slides: Slide[]; label: string; replay: boolean; onClose: () => void }) {
  const [index, setIndex] = useState(0);
  // Under reduced motion stats.css removes the progress animation, so cards only advance by hand.
  const [paused, setPaused] = useState(false);
  const [audioEnabled, setAudioEnabled] = useState(replay);
  const dialog = useRef<HTMLDivElement>(null);
  const owner = useId();
  const controller = useSiteAudio();
  const audio = useSiteAudioSnapshot();
  const slide = slides[index];
  const hasAudio = slides.some((item) => item.previewUrl);
  const url = slide.previewUrl;
  const blocked = audio.owner === owner && (audio.status === "blocked" || audio.status === "error");
  const muted = !audioEnabled || blocked || audio.muted || audio.owner !== owner;

  useEffect(() => {
    controller.claim(owner);
    return () => controller.release(owner);
  }, [controller, owner]);
  useEffect(() => {
    if (controller.getSnapshot().owner !== owner) return;
    if (!url) controller.clear(owner);
    else if (paused) controller.pause(owner);
    else if (audioEnabled) controller.play(owner, { id: url, url });
  }, [controller, owner, url, paused, audioEnabled]);

  function toggleAudio() {
    controller.setMuted(!muted);
    if (muted && (!audioEnabled || blocked || audio.owner !== owner)) {
      setAudioEnabled(true);
      if (url && !paused) controller.play(owner, { id: url, url });
    }
  }

  const last = slides.length - 1;
  const go = useCallback((next: number) => {
    if (next > last) onClose();
    else setIndex(Math.max(0, next));
  }, [last, onClose]);

  useEffect(() => {
    const returnTo = document.activeElement as HTMLElement | null;
    dialog.current?.focus();
    document.documentElement.classList.add("has-dialog");
    return () => {
      document.documentElement.classList.remove("has-dialog");
      if (returnTo?.isConnected && returnTo !== document.body) returnTo.focus();
      else document.getElementById("main")?.focus();
    };
  }, []);

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === "Escape") { event.preventDefault(); onClose(); }
    else if (event.key === "ArrowRight") { event.preventDefault(); go(index + 1); }
    else if (event.key === "ArrowLeft") { event.preventDefault(); go(index - 1); }
    else if (event.key === "Tab" && dialog.current) {
      const items = [...dialog.current.querySelectorAll<HTMLElement>("a[href], button:not([disabled]):not([aria-hidden='true'])")];
      const visible = items.filter((item) => item.getClientRects().length > 0);
      const [first, final] = [visible[0], visible.at(-1)];
      if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog.current)) { event.preventDefault(); final?.focus(); }
      else if (!event.shiftKey && document.activeElement === final) { event.preventDefault(); first?.focus(); }
    }
  };

  const audioLabel = muted ? "Unmute recap audio" : "Mute recap audio";
  return (
    <div className="rc-scrim" onClick={onClose}>
      <div
        ref={dialog} className="rc-story" data-audio={hasAudio || undefined} role="dialog" aria-modal="true" aria-label={label} tabIndex={-1}
        style={{ "--rc-bg": slide.tone } as React.CSSProperties} onClick={(event) => event.stopPropagation()} onKeyDown={onKeyDown}
      >
        <div className="rc-bars" aria-hidden="true">
          {slides.map((item, position) => (
            <span key={item.key}>
              <i
                key={position === index ? `run-${index}` : "idle"}
                data-state={position < index ? "done" : position === index ? "run" : "todo"}
                style={{ animationDuration: `${slideMs}ms`, animationPlayState: paused ? "paused" : "running" }}
                onAnimationEnd={position === index ? () => go(index + 1) : undefined}
              />
            </span>
          ))}
        </div>
        <div className="rc-top">
          <span className="rc-who mono">albumlog · {index + 1}/{slides.length}</span>
          <div className="rc-top-actions">
            {hasAudio && (
              <button type="button" className="rc-icon" onClick={toggleAudio} aria-label={audioLabel}
                title={slide.previewTrackTitle ? `${audioLabel} · ${slide.previewTrackTitle}` : audioLabel}>
                {muted ? <VolumeX aria-hidden="true" /> : <Volume2 aria-hidden="true" />}
              </button>
            )}
            <button type="button" className="rc-icon rc-pause" onClick={() => setPaused(!paused)} aria-label={paused ? "Play story" : "Pause story"} aria-pressed={paused}>
              {paused ? <Play aria-hidden="true" /> : <Pause aria-hidden="true" />}
            </button>
            <button type="button" className="rc-skip" onClick={onClose}><X aria-hidden="true" /> Skip</button>
          </div>
        </div>
        <button type="button" className="rc-tap rc-tap-l" tabIndex={-1} aria-hidden="true" onClick={() => go(index - 1)} />
        <button type="button" className="rc-tap rc-tap-r" tabIndex={-1} aria-hidden="true" onClick={() => go(index + 1)} />
        <section key={slide.key} className="rc-slide" aria-live="polite">{slide.content}</section>
        <div className="rc-nav">
          <span className="rc-hint mono">← → to step · Esc to close</span>
          <div className="rc-arrows">
            <button type="button" className="rc-icon" onClick={() => go(index - 1)} disabled={index === 0} aria-label="Previous card"><ArrowLeft aria-hidden="true" /></button>
            <button type="button" className="rc-icon" onClick={() => go(index + 1)} aria-label={index === last ? "Finish" : "Next card"}><ArrowRight aria-hidden="true" /></button>
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * Site-wide visitor recap. First visit: a skippable intro prompt. Return visit: a "since you were last here"
 * mini-Wrapped, only when there are new listens; otherwise it stays silent. Checks once per browser session.
 */
export function VisitorRecap() {
  const [prompt, setPrompt] = useState<Mode | null>(null);
  const [story, setStory] = useState<Mode | null>(null);

  useEffect(() => {
    if (read(session, checkedKey)) return;
    const controller = new AbortController();
    const { signal } = controller;
    const last = read(local, lastVisitedKey);
    const valid = last && Date.parse(last) <= Date.now() ? last : null;

    if (valid) {
      fetchRecap(signal, valid).then((data) => {
        if (signal.aborted) return;
        write(session, checkedKey, "1");
        if (data.newListenCount > 0) setPrompt({ kind: "recap", data, replay: false });
        else markVisited();
      }, () => { /* Retain the previous visit so the next load can retry. */ });
    } else if (!read(local, introSeenKey)) {
      const offerIntro = (data: RecapData | null) => {
        if (signal.aborted) return;
        write(session, checkedKey, "1");
        setPrompt({ kind: "intro", data, replay: false });
      };
      fetchRecap(signal).then(offerIntro, () => offerIntro(null));
    } else {
      write(session, checkedKey, "1");
      markVisited();
    }
    return () => controller.abort();
  }, []);

  useEffect(() => {
    let replay: AbortController | undefined;
    const onReplay = () => {
      replay?.abort();
      replay = new AbortController();
      const { signal } = replay;
      const since = new Date(Date.now() - replayDays * 86_400_000).toISOString();
      fetchRecap(signal, since).then(
        (data) => {
          if (!signal.aborted) setStory({ kind: data.newListenCount > 0 ? "recap" : "intro", data, replay: true });
        },
        () => {
          if (!signal.aborted) setStory({ kind: "intro", data: null, replay: true });
        },
      );
    };
    window.addEventListener(replayRecapEvent, onReplay);
    return () => {
      window.removeEventListener(replayRecapEvent, onReplay);
      replay?.abort();
    };
  }, []);

  const dismiss = useCallback(() => {
    markVisited();
    setPrompt(null);
  }, []);
  const closeStory = useCallback(() => {
    if (story && !story.replay) markVisited();
    setStory(null);
  }, [story]);

  return (
    <>
      {prompt && !story && (
        <aside className="rc-prompt" role="dialog" aria-labelledby="rc-prompt-title" aria-describedby="rc-prompt-body">
          <span className="rc-tape" aria-hidden="true" />
          <p className="rc-prompt-from mono">{prompt.kind === "intro" ? "A note from the shop" : "Welcome back"}</p>
          <h2 id="rc-prompt-title" className="rc-prompt-title">
            {prompt.kind === "intro" ? <>Is this your <em>first time</em> visiting?</>
              : <>Since you were last here <em>{sinceText(prompt.data.daysSince)}</em>…</>}
          </h2>
          <p id="rc-prompt-body" className="rc-prompt-body">
            {prompt.kind === "intro" ? "Take a 30-second tour of the crate, graph, and live player."
              : `${plural(prompt.data.newListenCount, "new listen")}${prompt.data.newAlbums.length ? ` and ${plural(prompt.data.newAlbums.length, "new album")}` : ""}. Want the quick recap?`}
          </p>
          <div className="rc-prompt-actions">
            <button type="button" className="btn-primary" onClick={() => { setStory(prompt); setPrompt(null); }}>
              {prompt.kind === "intro" ? "Show me around" : "Play the recap"}
            </button>
            <button type="button" className="btn-secondary" onClick={dismiss}>{prompt.kind === "intro" ? "I’ve been here" : "Skip"}</button>
          </div>
          <button type="button" className="rc-prompt-close" aria-label="Dismiss" onClick={dismiss}><X aria-hidden="true" /></button>
        </aside>
      )}
      {story && (
        <Story
          key={`${story.kind}-${story.replay}`}
          slides={story.kind === "intro" ? introSlides(story.data, closeStory) : recapSlides(story.data, story.replay, closeStory)}
          label={story.kind === "intro" ? "Welcome tour" : "Listening recap"} replay={story.replay} onClose={closeStory}
        />
      )}
    </>
  );
}
