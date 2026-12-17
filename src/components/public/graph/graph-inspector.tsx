"use client";

import {
  Check, ChevronDown, Compass, Disc3, ExternalLink, LoaderCircle, LogIn, Pause, Play, Plus, X,
} from "lucide-react";
import Link from "next/link";
import { useEffect, useId, useMemo, useState } from "react";

import { CoverArt, artistLine } from "@/components/public/cover-art";
import { useSiteAudio, useSiteAudioSnapshot } from "@/components/public/site-audio";
import type { AlbumDetailData } from "@/components/public/types";
import { formatRating } from "@/lib/catalog-filters";
import { albumPreviewQueue, firstAlbumPreview, isAudioPlaying } from "@/lib/site-audio";

import {
  modes, safeHttps, statusName, type AddState, type Discovery, type GraphAlbum, type Mode, type Release, type SimilarMatch,
} from "./types";

type TopMatches = Partial<Record<Mode, SimilarMatch | null>>;

export type GraphNeighbor = {
  album: GraphAlbum;
  similarity: number;
};

function useAlbumDetail(album: GraphAlbum) {
  const [detail, setDetail] = useState<AlbumDetailData | null>(null);
  useEffect(() => {
    const abort = new AbortController();
    fetch(`/api/albums/${encodeURIComponent(album.slug)}`, { signal: abort.signal })
      .then((response) => (response.ok ? response.json() : null))
      .then((data) => { if (!abort.signal.aborted) setDetail(data); })
      .catch(() => {});
    return () => abort.abort();
  }, [album.slug]);
  return detail;
}

function useModelComparison(albumId: string, enabled: boolean) {
  const [top, setTop] = useState<TopMatches | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const abort = new AbortController();
    const get = (url: string) => fetch(url, { signal: abort.signal }).then((r) => (r.ok ? r.json() : null));
    Promise.all(modes.map(({ value }) =>
      get(`/api/similarity/${albumId}?mode=${value}&limit=1`)
        .then((body: { matches?: SimilarMatch[] } | null) => [value, body?.matches?.[0] ?? null] as const),
    )).then((rows) => { if (!abort.signal.aborted) setTop(Object.fromEntries(rows)); }, () => {});
    return () => abort.abort();
  }, [albumId, enabled]);
  return top;
}

function AddButton({ release, state, onAdd }: { release: Release; state: AddState | undefined; onAdd: (release: Release) => void }) {
  if (state?.status === "added") {
    return (
      <Link href={`/?album=${encodeURIComponent(state.slug)}`} className="add-btn is-added">
        <Check aria-hidden="true" />In Listen-to
      </Link>
    );
  }
  return (
    <button
      type="button" className="add-btn" disabled={state?.status === "saving"} onClick={() => onAdd(release)}
      aria-label={`Add ${release.title} by ${release.artistName} to Listen-to list`}
    >
      {state?.status === "saving" ? <LoaderCircle className="spin" aria-hidden="true" /> : <Plus aria-hidden="true" />}
      Add to Listen-to
    </button>
  );
}

function AddFeedback({ state }: { state: AddState | undefined }) {
  if (state?.status === "auth") {
    return (
      <div className="auth-prompt" role="alert">
        <LogIn aria-hidden="true" />
        <p>Adding records needs the admin. <a href="/admin/login?next=%2Fadmin" target="_blank" rel="noreferrer">Sign in</a>, then try again.</p>
      </div>
    );
  }
  if (state?.status === "error") return <p className="inspector-error" role="alert">{state.message}</p>;
  if (state?.status === "added" && state.note) return <p className="inspector-note" role="status">{state.note}</p>;
  return null;
}

function SpotifyToggle({ value, onChange }: { value: boolean; onChange: (value: boolean) => void }) {
  return (
    <label className="switch-row">
      <input type="checkbox" className="switch" checked={value} onChange={(event) => onChange(event.target.checked)} />
      <span>Also save to Spotify library</span>
    </label>
  );
}

type Shared = {
  adds: Record<string, AddState>;
  onAdd: (release: Release) => void;
  saveToSpotify: boolean;
  onSaveToSpotify: (value: boolean) => void;
  onSelect: (id: string) => void;
  onInspectAlbum: (album: GraphAlbum) => void;
};

function AlbumPanel({ album, neighbors, discovery, onDiscover, ...shared }: Shared & {
  album: GraphAlbum;
  neighbors: GraphNeighbor[];
  discovery: Discovery | undefined;
  onDiscover: () => void;
}) {
  const detail = useAlbumDetail(album);
  const [compareOpen, setCompareOpen] = useState(false);
  const top = useModelComparison(album.id, compareOpen);
  const audioOwner = useId();
  const controller = useSiteAudio();
  const audio = useSiteAudioSnapshot();
  const queue = useMemo(() => albumPreviewQueue(detail?.tracks ?? []), [detail?.tracks]);
  const firstClip = useMemo(() => firstAlbumPreview(queue), [queue]);
  const firstTrack = firstClip ? detail?.tracks.find((t) => t.id === firstClip.id) : null;
  const playing = audio.owner === audioOwner && isAudioPlaying(audio.status);

  useEffect(() => () => controller.release(audioOwner), [controller, audioOwner]);

  const rating = formatRating(detail?.rating);
  const artists = detail?.artists ?? [];

  return (
    <>
      <div className="inspector-hero">
        <div className="inspector-cover">
          <CoverArt album={album} artists={artists} sizes="84px" thumbWidth={192} eager />
        </div>
        <div className="inspector-heading">
          <span className={`meta-badge ${album.status === "listen_to" ? "queued" : album.status === "pending_review" ? "pending" : ""}`}>
            {statusName(album.status)}
          </span>
          <h2 id="inspector-title" className="inspector-title">{album.title}</h2>
          <p className="inspector-artist">{detail ? artistLine(artists) : <span className="skeleton-line short" />}</p>
          <p className="inspector-facts num">
            {rating ? <><strong>{rating}</strong>/100</> : album.status === "listen_to" ? "Queued to hear" : detail ? "Not rated yet" : ""}
            {detail?.releaseYear && <> · {detail.releaseYear}</>}
          </p>
        </div>
      </div>

      <div className="inspector-cta-row">
        {firstClip && (
          <button
            type="button"
            className="btn-primary inspector-listen"
            onClick={() => (playing ? controller.pause(audioOwner) : controller.play(audioOwner, firstClip, queue))}
          >
            {playing ? <Pause size={15} aria-hidden="true" /> : <Play size={15} aria-hidden="true" />}
            <span>{playing ? "Pause" : firstTrack ? `Listen · ${firstTrack.title}` : "Listen"}</span>
          </button>
        )}
        <button
          type="button"
          className="btn-secondary inspector-open"
          onClick={() => shared.onInspectAlbum(album)}
        >
          <Disc3 size={15} aria-hidden="true" />Open sleeve
        </button>
      </div>

      {neighbors.length > 0 && (
        <section className="inspector-section" aria-labelledby="neighbors-label">
          <h3 id="neighbors-label" className="section-label">Closest on map</h3>
          <ul className="neighbor-list">
            {neighbors.map(({ album: neighbor, similarity }) => (
              <li key={neighbor.id}>
                <button type="button" className="neighbor-row" onClick={() => shared.onSelect(neighbor.id)}>
                  <span className="neighbor-cover">
                    <CoverArt album={neighbor} artists={[]} sizes="36px" thumbWidth={96} />
                  </span>
                  <span className="neighbor-info">
                    <span className="neighbor-title">{neighbor.title}</span>
                    <span className="neighbor-status">{statusName(neighbor.status)}</span>
                  </span>
                  <span className="model-score num">{Math.round(similarity * 100)}%</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="inspector-section" aria-labelledby="top-match-label">
        <button
          type="button"
          id="top-match-label"
          className="inspector-disclosure"
          aria-expanded={compareOpen}
          onClick={() => setCompareOpen((open) => !open)}
        >
          <span className="section-label">Compare across models</span>
          <ChevronDown size={15} className={compareOpen ? "is-open" : undefined} aria-hidden="true" />
        </button>
        {compareOpen && (
          <ul className="model-matches">
            {modes.map(({ value, label }) => {
              const match = top?.[value];
              return (
                <li key={value}>
                  <span className="model-name">{label}</span>
                  {!top ? <span className="skeleton-line" /> : match ? (
                    <button type="button" className="model-match" onClick={() => shared.onSelect(match.id)}>
                      <span className="model-match-title">{match.title}</span>
                      <span className="model-score num">{Math.round(match.similarity * 100)}%</span>
                    </button>
                  ) : <span className="model-missing">No embedding yet</span>}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className="inspector-section" aria-labelledby="discover-label">
        <h3 id="discover-label" className="section-label">Outside the library</h3>
        {!discovery ? (
          <button type="button" className="btn-secondary discover-btn" onClick={onDiscover}>
            <Compass aria-hidden="true" />Find similar albums outside my library
          </button>
        ) : discovery.status === "loading" ? (
          <p className="inspector-note"><LoaderCircle className="spin" aria-hidden="true" /> Asking Last.fm and MusicBrainz…</p>
        ) : discovery.status === "error" ? (
          <>
            <p className="inspector-error" role="alert">{discovery.message}</p>
            <button type="button" className="btn-secondary" onClick={onDiscover}>Try again</button>
          </>
        ) : !discovery.releases.length ? (
          <p className="inspector-note">No new records found near this one.</p>
        ) : (
          <>
            <p className="inspector-note">Dashed nodes on the map are records you don’t own yet.</p>
            <SpotifyToggle value={shared.saveToSpotify} onChange={shared.onSaveToSpotify} />
            <ul className="release-list">
              {discovery.releases.map((release) => (
                <li key={release.id} className="release-row">
                  <button type="button" className="release-pick" onClick={() => shared.onSelect(release.id)}>
                    <span className="release-title">{release.title}</span>
                    <span className="release-artist">{release.artistName}</span>
                  </button>
                  <AddButton release={release} state={shared.adds[release.id]} onAdd={shared.onAdd} />
                  <AddFeedback state={shared.adds[release.id]} />
                </li>
              ))}
            </ul>
          </>
        )}
      </section>
    </>
  );
}

function ReleasePanel({ release, anchor, ...shared }: Shared & { release: Release; anchor: GraphAlbum | undefined }) {
  const cover = { slug: release.id, title: release.title, coverPath: null, coverUrl: safeHttps(release.coverUrl) };
  const link = safeHttps(release.externalUrl);
  return (
    <>
      <div className="inspector-hero">
        <div className="inspector-cover is-ghost"><CoverArt album={cover} artists={[{ name: release.artistName }]} sizes="84px" thumbWidth={192} eager /></div>
        <div className="inspector-heading">
          <span className="meta-badge external">Discovery · {release.provider === "lastfm" ? "Last.fm" : "MusicBrainz"}</span>
          <h2 id="inspector-title" className="inspector-title">{release.title}</h2>
          <p className="inspector-artist">{release.artistName}</p>
          {anchor && (
            <p className="inspector-facts">
              Near <button type="button" className="text-btn" onClick={() => shared.onSelect(anchor.id)}>{anchor.title}</button>
            </p>
          )}
        </div>
      </div>
      <div className="inspector-section">
        <SpotifyToggle value={shared.saveToSpotify} onChange={shared.onSaveToSpotify} />
        <div className="release-actions">
          <AddButton release={release} state={shared.adds[release.id]} onAdd={shared.onAdd} />
          {link && <a href={link} className="btn-secondary external" target="_blank" rel="noreferrer">View source<ExternalLink aria-hidden="true" /></a>}
        </div>
        <AddFeedback state={shared.adds[release.id]} />
      </div>
    </>
  );
}

export type InspectorTarget = { kind: "album"; album: GraphAlbum } | { kind: "release"; release: Release; anchor: GraphAlbum | undefined };

export function GraphInspector({ target, neighbors, discovery, onDiscover, onClose, ...shared }: Shared & {
  target: InspectorTarget;
  neighbors: GraphNeighbor[];
  discovery: Discovery | undefined;
  onDiscover: () => void;
  onClose: () => void;
}) {
  return (
    <aside className="inspector" aria-labelledby="inspector-title">
      <div className="sheet-grip" aria-hidden="true" />
      <button type="button" className="icon-btn inspector-close" aria-label="Close inspector" onClick={onClose}><X aria-hidden="true" /></button>
      <div className="inspector-body">
        {target.kind === "album"
          ? <AlbumPanel key={target.album.id} album={target.album} neighbors={neighbors} discovery={discovery} onDiscover={onDiscover} {...shared} />
          : <ReleasePanel key={target.release.id} release={target.release} anchor={target.anchor} {...shared} />}
      </div>
    </aside>
  );
}
