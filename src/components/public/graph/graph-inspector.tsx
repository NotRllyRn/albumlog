"use client";

import { ArrowUpRight, Check, Compass, ExternalLink, LoaderCircle, LogIn, Plus, X } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";

import { CoverArt, artistLine } from "@/components/public/cover-art";
import type { AlbumDetailData } from "@/components/public/types";
import { formatRating } from "@/lib/catalog-filters";

import {
  modes, safeHttps, statusName, type AddState, type Discovery, type GraphAlbum, type Mode, type Release, type SimilarMatch,
} from "./types";

type TopMatches = Partial<Record<Mode, SimilarMatch | null>>;

function useAlbumFacts(album: GraphAlbum) {
  const [detail, setDetail] = useState<AlbumDetailData | null>(null);
  const [top, setTop] = useState<TopMatches | null>(null);
  useEffect(() => {
    const abort = new AbortController();
    const get = (url: string) => fetch(url, { signal: abort.signal }).then((response) => response.ok ? response.json() : null);
    get(`/api/albums/${encodeURIComponent(album.slug)}`).then(setDetail, () => {});
    Promise.all(modes.map(({ value }) =>
      get(`/api/similarity/${album.id}?mode=${value}&limit=1`).then((body: { matches?: SimilarMatch[] } | null) => [value, body?.matches?.[0] ?? null] as const),
    )).then((rows) => setTop(Object.fromEntries(rows)), () => {});
    return () => abort.abort();
  }, [album.id, album.slug]);
  return { detail, top };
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
};

function AlbumPanel({ album, discovery, onDiscover, ...shared }: Shared & {
  album: GraphAlbum; discovery: Discovery | undefined; onDiscover: () => void;
}) {
  const { detail, top } = useAlbumFacts(album);
  const rating = formatRating(detail?.rating);
  const artists = detail?.artists ?? [];
  return (
    <>
      <div className="inspector-hero">
        <div className="inspector-cover"><CoverArt album={album} artists={artists} eager /></div>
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
      <Link href={`/?album=${encodeURIComponent(album.slug)}`} className="btn-secondary inspector-open">Open in crate<ArrowUpRight aria-hidden="true" /></Link>

      <section className="inspector-section" aria-labelledby="top-match-label">
        <h3 id="top-match-label" className="section-label">Top match by model</h3>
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
      </section>

      <section className="inspector-section" aria-labelledby="discover-label">
        <h3 id="discover-label" className="section-label">Outside the library</h3>
        {!discovery ? (
          <button type="button" className="btn-primary discover-btn" onClick={onDiscover}>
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
            <p className="inspector-note">Dashed ochre nodes on the map are records you don’t own yet.</p>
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
        <div className="inspector-cover is-ghost"><CoverArt album={cover} artists={[{ name: release.artistName }]} eager /></div>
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

export function GraphInspector({ target, discovery, onDiscover, onClose, ...shared }: Shared & {
  target: InspectorTarget; discovery: Discovery | undefined; onDiscover: () => void; onClose: () => void;
}) {
  return (
    <aside className="inspector" aria-labelledby="inspector-title">
      <div className="sheet-grip" aria-hidden="true" />
      <button type="button" className="icon-btn inspector-close" aria-label="Close inspector" onClick={onClose}><X aria-hidden="true" /></button>
      <div className="inspector-body">
        {target.kind === "album"
          ? <AlbumPanel key={target.album.id} album={target.album} discovery={discovery} onDiscover={onDiscover} {...shared} />
          : <ReleasePanel key={target.release.id} release={target.release} anchor={target.anchor} {...shared} />}
      </div>
    </aside>
  );
}
