"use client";

import { Disc3, X } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useState } from "react";

import { CoverArt } from "@/components/public/cover-art";
import { useSiteAudio } from "@/components/public/site-audio";
import type { RecapData } from "@/components/public/types";
import { buildIntroBeats, buildRecapBeats } from "./recap-beats";
import { crossfadeMs, dedupeAlbums, plural, recapWindowLabel, replayDays, replayRecapEvent, sinceText, wholeHours } from "./recap-model";
import { ListeningRoom } from "./recap-stage";

const lastVisitedKey = "albumlog_last_visited_at";
const introSeenKey = "albumlog_intro_seen";
const checkedKey = "albumlog_recap_checked";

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

type Mode = ({ kind: "intro"; data: RecapData | null } | { kind: "recap"; data: RecapData }) & {
  replay: boolean;
  launcher?: HTMLElement | null;
};

/**
 * Site-wide listening room experience.
 * First visits start with an optional archive tour.
 * Returning visitors get chapters drawn from their time away.
 * Manual replay from /stats: opens straight into "Last 30 days".
 */
export function VisitorRecap() {
  const [prompt, setPrompt] = useState<Mode | null>(null);
  const [ticketPlayed, setTicketPlayed] = useState(false);
  const [story, setStory] = useState<Mode | null>(null);
  const storyOwner = useId();
  const controller = useSiteAudio();

  useEffect(() => {
    if (read(session, checkedKey)) return;
    const abort = new AbortController();
    const { signal } = abort;
    const last = read(local, lastVisitedKey);
    const valid = last && Date.parse(last) <= Date.now() ? last : null;

    if (valid) {
      fetchRecap(signal, valid).then((data) => {
        if (signal.aborted) return;
        write(session, checkedKey, "1");
        if (data.hasNewActivity) setPrompt({ kind: "recap", data, replay: false });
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
    return () => abort.abort();
  }, []);

  useEffect(() => {
    let replayAbort: AbortController | undefined;
    const onReplay = (event: Event) => {
      const launcher = event.target instanceof HTMLElement ? event.target : document.activeElement instanceof HTMLElement ? document.activeElement : null;
      replayAbort?.abort();
      replayAbort = new AbortController();
      const { signal } = replayAbort;
      controller.unlockDecks(storyOwner);
      const since = new Date(Date.now() - replayDays * 86_400_000).toISOString();
      fetchRecap(signal, since).then(
        (data) => {
          if (!signal.aborted) {
            setPrompt(null);
            setStory({ kind: "recap", data, replay: true, launcher });
          }
        },
        () => {
          if (!signal.aborted) {
            setPrompt(null);
            setStory({ kind: "intro", data: null, replay: true, launcher });
          }
        },
      );
    };
    window.addEventListener(replayRecapEvent, onReplay);
    return () => {
      window.removeEventListener(replayRecapEvent, onReplay);
      replayAbort?.abort();
      controller.release(storyOwner);
    };
  }, [controller, storyOwner]);

  const dismiss = useCallback(() => {
    markVisited();
    setPrompt(null);
  }, []);

  const closeStory = useCallback(() => {
    if (story && !story.replay) markVisited();
    setStory(null);
  }, [story]);

  const launchFromTicket = (mode: Mode, launcher: HTMLButtonElement) => {
    controller.unlockDecks(storyOwner);
    if (mode.data) {
      const beats = mode.kind === "intro" ? buildIntroBeats(mode.data) : buildRecapBeats(mode.data, mode.replay);
      const first = beats[0];
      if (first?.audio) {
        controller.crossfade(storyOwner, { id: first.audio.url, url: first.audio.url }, {
          durationMs: first.interactive ? 520 : crossfadeMs,
          playlist: first.rackAudio?.map(track => ({ id: track.url, url: track.url })),
          preloadUrl: beats[1]?.audio?.url,
        });
      }
    }
    setTicketPlayed(true);
    setStory({ ...mode, launcher });
  };

  const ticketSleeves = useMemo(() => {
    if (!prompt?.data) return [];
    const primary = prompt.kind === "recap"
      ? [...prompt.data.newAlbums, ...(prompt.data.mostSpunAlbum ? [prompt.data.mostSpunAlbum] : [])]
      : prompt.data.archiveSummary.favoriteAlbums;
    return dedupeAlbums([primary, prompt.data.backdropCovers], 3);
  }, [prompt]);

  const activeStage = useMemo(() => {
    if (!story) return null;
    const beats = story.kind === "intro" ? buildIntroBeats(story.data) : buildRecapBeats(story.data, story.replay);
    const stageAlbums = story.data
      ? dedupeAlbums([
          story.data.backdropCovers,
          story.data.newAlbums,
          story.data.mostSpunAlbum ? [story.data.mostSpunAlbum] : [],
          story.data.archiveSummary.favoriteAlbums,
        ], 16)
      : [];
    const contextLabel = story.kind === "intro"
      ? "Archive tour"
      : recapWindowLabel(story.data, story.replay);
    const label = story.kind === "intro" ? "Archive listening room tour" : "Listening room recap";
    return { beats, stageAlbums, contextLabel, label };
  }, [story]);

  return (
    <>
      {prompt && (
        <aside className="rc-ticket" role="region" data-played={ticketPlayed || undefined} aria-label="Listening room invite">
          {ticketSleeves.length > 0 && (
            <div className="rc-ticket-fan" aria-hidden="true">
              {ticketSleeves.map((album, idx) => (
                <span key={album.id} className={`rc-fan-sleeve rc-fan-${idx}`}>
                  <CoverArt album={album} artists={album.artists} sizes="84px" eager />
                </span>
              ))}
            </div>
          )}

          <div className="rc-ticket-body">
            <p className="rc-ticket-kicker">
              {prompt.kind === "intro"
                ? "Listening room"
                : `Since you were last here · ${sinceText(prompt.data.daysSince)}`}
            </p>
            <h2 id="rc-ticket-title" className="rc-ticket-title">
              {prompt.kind === "intro"
                ? (prompt.data?.archiveSummary.totalAlbums
                  ? `${plural(prompt.data.archiveSummary.totalAlbums, "album")}, front to back.`
                  : "Every album, front to back.")
                : (prompt.data.newAlbums.length > 0
                  ? `${plural(prompt.data.newAlbums.length, "new album")} hit the crate.`
                  : `${wholeHours(prompt.data.windowHours)} spun in the room.`)}
            </h2>
            <p className="rc-ticket-sub">
              {prompt.kind === "intro"
                ? (prompt.data?.archiveSummary
                  ? `${wholeHours(prompt.data.archiveSummary.totalHours)} on the turntable`
                  : "Rated out of 100 and mapped by sound.")
                : (prompt.data.windowHours > 0 && prompt.data.newAlbums.length > 0
                  ? `${wholeHours(prompt.data.windowHours)} logged${prompt.data.topGenre ? ` · mostly ${prompt.data.topGenre.name}` : ""}`
                  : prompt.data.topGenre
                    ? `Mostly ${prompt.data.topGenre.name}`
                    : "Catch up with sound previews.")}
            </p>
            <div className="rc-ticket-actions">
              <button type="button" className="rc-ticket-cta" onClick={event => launchFromTicket(prompt, event.currentTarget)}>
                <Disc3 size={15} aria-hidden="true" />
                <span>{ticketPlayed ? "Replay listening room" : prompt.kind === "intro" ? "Drop the needle · 30s tour" : "Drop the needle · recap"}</span>
              </button>
            </div>
          </div>

          <button type="button" className="rc-ticket-close" aria-label="Dismiss listening room invite" onClick={dismiss}>
            <X size={15} aria-hidden="true" />
          </button>
        </aside>
      )}

      {story && activeStage && (
        <ListeningRoom
          key={`${story.kind}-${story.replay}`}
          beats={activeStage.beats}
          stageAlbums={activeStage.stageAlbums}
          label={activeStage.label}
          contextLabel={activeStage.contextLabel}
          owner={storyOwner}
          launcher={story.launcher ?? null}
          onClose={closeStory}
        />
      )}
    </>
  );
}
