"use client";

import { ListMusic, Play } from "lucide-react";
import { Fragment, useState } from "react";

import { cmsRequest, Field } from "@/components/admin/cms-controls";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import type { YouTubeInspectResult, YouTubeSearchResult } from "@/lib/youtube";

const singleMaxSeconds = 360; // 6 minutes

function formatDuration(seconds: number | null) {
  if (seconds === null) return "—";
  const whole = Math.floor(seconds);
  const minutes = Math.floor(whole / 60);
  const remainder = String(whole % 60).padStart(2, "0");
  if (minutes < 60) return `${minutes}:${remainder}`;
  return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}:${remainder}`;
}

function normTitle(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9\u00c0-\u024f\u0400-\u04ff\u3040-\u30ff\u4e00-\u9fff]+/g, " ").trim();
}

function countTitleMatches(candidateTitles: readonly string[], existingTitles: readonly string[]) {
  if (!existingTitles.length || !candidateTitles.length) return 0;
  const set = new Set(candidateTitles.map(normTitle).filter(Boolean));
  return existingTitles.filter((t) => set.has(normTitle(t))).length;
}

type ImportTrack = { title: string; durationMs: number | null };

function candidateTracksFromInspect(inspect: YouTubeInspectResult, albumTitle: string): ImportTrack[] {
  if (inspect.kind === "playlist") {
    return inspect.items.map((item) => ({
      title: item.title.slice(0, 300),
      durationMs: item.durationSeconds ? Math.round(item.durationSeconds * 1000) : null,
    }));
  }
  if (inspect.chapters.length >= 2) {
    return inspect.chapters.map((ch) => ({
      title: ch.title.slice(0, 300),
      durationMs: Math.max(1_000, Math.round((ch.endSeconds - ch.startSeconds) * 1000)),
    }));
  }
  if (inspect.durationSeconds !== null && inspect.durationSeconds > 0 && inspect.durationSeconds < singleMaxSeconds) {
    return [{ title: albumTitle.slice(0, 300), durationMs: Math.round(inspect.durationSeconds * 1000) }];
  }
  return [];
}

export function YouTubeAudioPicker({
  endpoint, albumTitle, existingTrackTitles, initialQuery, initialAudioSourceUrl, disabled,
}: {
  endpoint: string;
  albumTitle: string;
  existingTrackTitles: string[];
  initialQuery: string;
  initialAudioSourceUrl: string | null;
  disabled: boolean;
}) {
  const [query, setQuery] = useState(initialQuery.slice(0, 200));
  const [sourceUrl, setSourceUrl] = useState(initialAudioSourceUrl);
  const [directUrl, setDirectUrl] = useState("");
  const [results, setResults] = useState<YouTubeSearchResult[] | null>(null);
  const [previewKey, setPreviewKey] = useState<string | null>(null);
  const [inspectByUrl, setInspectByUrl] = useState<Record<string, YouTubeInspectResult>>({});
  const [inspectingUrl, setInspectingUrl] = useState<string | null>(null);
  const [directInspect, setDirectInspect] = useState<YouTubeInspectResult | null>(null);
  const [embedTarget, setEmbedTarget] = useState<{ videoId: string; startSec?: number } | null>(null);
  const [importEnabled, setImportEnabled] = useState(existingTrackTitles.length === 0);
  const [action, setAction] = useState<"search" | "save" | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const busy = disabled || action !== null;

  async function inspectUrl(url: string, forDirect = false) {
    if (inspectByUrl[url]) {
      if (forDirect) setDirectInspect(inspectByUrl[url]);
      return inspectByUrl[url];
    }
    setInspectingUrl(url);
    setError("");
    try {
      const data = await cmsRequest<{ inspect: YouTubeInspectResult }>(`${endpoint}/youtube-inspect`, "POST", { url });
      setInspectByUrl((prev) => ({ ...prev, [url]: data.inspect }));
      if (forDirect) setDirectInspect(data.inspect);
      return data.inspect;
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn’t inspect YouTube URL.");
      return null;
    } finally {
      setInspectingUrl((cur) => (cur === url ? null : cur));
    }
  }

  async function search() {
    if (busy || !query.trim()) return;
    setAction("search");
    setError("");
    setNotice("");
    setResults(null);
    setPreviewKey(null);
    setEmbedTarget(null);
    try {
      const data = await cmsRequest<{ results: YouTubeSearchResult[] }>(`${endpoint}/youtube-search`, "POST", { query });
      setResults(data.results);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn’t search YouTube.");
    } finally {
      setAction(null);
    }
  }

  async function save(url: string | null, inspect?: YouTubeInspectResult | null) {
    if (busy) return;
    setAction("save");
    setError("");
    setNotice("");
    try {
      const importTracks = url && importEnabled && existingTrackTitles.length === 0 && inspect
        ? candidateTracksFromInspect(inspect, albumTitle)
        : undefined;
      const result = await cmsRequest<{ audioSourceUrl: string | null; queued: boolean; importedTracks?: number }>(
        `${endpoint}/audio-source`,
        "POST",
        importTracks?.length ? { url, importTracks } : { url },
      );
      setSourceUrl(result.audioSourceUrl);
      setDirectUrl("");
      setDirectInspect(null);
      if (!result.queued) {
        setNotice("Audio source cleared");
      } else if (result.importedTracks) {
        setNotice(`Saved, imported ${result.importedTracks} tracks, and queued audio embedding`);
      } else {
        setNotice("Saved and queued audio embedding");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn’t save the audio source.");
    } finally {
      setAction(null);
    }
  }

  function renderInspectPanel(inspect: YouTubeInspectResult | undefined, url: string, defaultVideoId: string | null) {
    const isLoading = inspectingUrl === url;
    const activeVideoId = embedTarget?.videoId ?? defaultVideoId ?? (inspect?.kind === "playlist" ? inspect.items[0]?.videoId ?? null : null);
    const startParam = embedTarget?.startSec !== undefined ? `?start=${Math.floor(embedTarget.startSec)}&autoplay=1` : "";
    const candidateTracks = inspect ? candidateTracksFromInspect(inspect, albumTitle) : [];
    const matchCount = inspect
      ? countTitleMatches(
          inspect.kind === "playlist" ? inspect.items.map((i) => i.title) : inspect.chapters.map((c) => c.title),
          existingTrackTitles,
        )
      : 0;
    const isLongUnchaptered = inspect?.kind === "video"
      && inspect.chapters.length < 2
      && inspect.durationSeconds !== null
      && inspect.durationSeconds >= singleMaxSeconds;

    return (
      <div className="space-y-3 rounded-md border border-border bg-muted/20 p-3">
        {activeVideoId && (
          <iframe
            key={`${activeVideoId}-${embedTarget?.startSec ?? "0"}`}
            title="YouTube preview player"
            src={`https://www.youtube-nocookie.com/embed/${activeVideoId}${startParam}`}
            width="360" height="202"
            className="aspect-video h-auto max-w-full rounded-md"
            loading="lazy"
            referrerPolicy="strict-origin-when-cross-origin"
            allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
            allowFullScreen
          />
        )}

        {isLoading && <p className="text-xs text-muted-foreground">Loading tracks &amp; chapters…</p>}

        {inspect && (
          <div className="space-y-2 text-xs">
            {inspect.kind === "playlist" && (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium">
                    Playlist · {inspect.items.length} videos
                    {existingTrackTitles.length > 0 && ` · matches ${matchCount}/${existingTrackTitles.length} tracks`}
                  </span>
                  {existingTrackTitles.length === 0 && candidateTracks.length > 0 && (
                    <label className="flex cursor-pointer items-center gap-1.5 font-medium">
                      <input type="checkbox" checked={importEnabled} onChange={(e) => setImportEnabled(e.target.checked)} />
                      Save {candidateTracks.length} tracks as album tracklist
                    </label>
                  )}
                </div>
                <ol className="max-h-56 divide-y divide-border overflow-y-auto rounded border border-border bg-background">
                  {inspect.items.map((item, idx) => (
                    <li key={`${item.videoId}-${idx}`} className="flex items-center justify-between gap-2 px-2 py-1.5">
                      <button
                        type="button"
                        className="flex min-w-0 flex-1 items-center gap-1.5 text-left hover:text-primary"
                        onClick={() => setEmbedTarget({ videoId: item.videoId, startSec: 0 })}
                      >
                        <Play className="size-3 shrink-0" aria-hidden />
                        <span className="tabular-nums text-muted-foreground">{idx + 1}.</span>
                        <span className="truncate">{item.title}</span>
                      </button>
                      <span className="shrink-0 tabular-nums text-muted-foreground">{formatDuration(item.durationSeconds)}</span>
                    </li>
                  ))}
                </ol>
              </>
            )}

            {inspect.kind === "video" && inspect.chapters.length >= 2 && (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium">
                    {inspect.chapters.length} chapters detected
                    {existingTrackTitles.length > 0 && ` · matches ${matchCount}/${existingTrackTitles.length} tracks`}
                  </span>
                  {existingTrackTitles.length === 0 && candidateTracks.length > 0 && (
                    <label className="flex cursor-pointer items-center gap-1.5 font-medium">
                      <input type="checkbox" checked={importEnabled} onChange={(e) => setImportEnabled(e.target.checked)} />
                      Save {candidateTracks.length} chapters as album tracklist
                    </label>
                  )}
                </div>
                <ol className="max-h-56 divide-y divide-border overflow-y-auto rounded border border-border bg-background">
                  {inspect.chapters.map((ch, idx) => (
                    <li key={`${ch.startSeconds}-${idx}`} className="flex items-center justify-between gap-2 px-2 py-1.5">
                      <button
                        type="button"
                        className="flex min-w-0 flex-1 items-center gap-1.5 text-left hover:text-primary"
                        onClick={() => setEmbedTarget({ videoId: inspect.videoId, startSec: ch.startSeconds })}
                      >
                        <Play className="size-3 shrink-0" aria-hidden />
                        <span className="w-12 shrink-0 tabular-nums text-muted-foreground">{formatDuration(ch.startSeconds)}</span>
                        <span className="truncate">{ch.title}</span>
                      </button>
                      <span className="shrink-0 tabular-nums text-muted-foreground">
                        {formatDuration(ch.endSeconds - ch.startSeconds)}
                      </span>
                    </li>
                  ))}
                </ol>
              </>
            )}

            {inspect.kind === "video" && inspect.chapters.length < 2 && (
              <div className="flex flex-wrap items-center justify-between gap-2 text-muted-foreground">
                <span>
                  {isLongUnchaptered
                    ? "No chapters (≥ 6 min) — will embed 5 evenly spaced 30s slices across the album (no fake tracks)."
                    : `Single video (${formatDuration(inspect.durationSeconds)}, < 6 min) — will embed as a single track.`}
                </span>
                {!isLongUnchaptered && existingTrackTitles.length === 0 && candidateTracks.length === 1 && (
                  <label className="flex cursor-pointer items-center gap-1.5 font-medium text-foreground">
                    <input type="checkbox" checked={importEnabled} onChange={(e) => setImportEnabled(e.target.checked)} />
                    Add as single track ({formatDuration(inspect.durationSeconds)})
                  </label>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    );
  }

  return (
    <section className="admin-editor-panel mb-4 space-y-4" aria-labelledby="album-audio-source-title">
      <header className="border-b border-border pb-3">
        <h2 id="album-audio-source-title" className="admin-display text-3xl">Audio source (YouTube override)</h2>
      </header>

      {sourceUrl && (
        <div className="flex items-center justify-between gap-x-4">
          <a href={sourceUrl} target="_blank" rel="noopener noreferrer"
            className="flex min-h-11 min-w-0 items-center break-all text-sm text-primary underline underline-offset-4">
            {sourceUrl}
          </a>
          <Button type="button" variant="ghost" className="min-h-11" disabled={busy} onClick={() => void save(null)}>
            Clear
          </Button>
        </div>
      )}

      <form className="grid items-end gap-2 sm:grid-cols-[minmax(0,1fr)_auto_auto]"
        onSubmit={(event) => { event.preventDefault(); void save(directUrl.trim(), directInspect); }}>
        <Field id="album-audio-source-url" label="YouTube video or playlist URL">
          <Input id="album-audio-source-url" type="url" className="h-11" value={directUrl}
            required maxLength={2048} disabled={busy} onChange={(event) => { setDirectUrl(event.target.value); setDirectInspect(null); }} />
        </Field>
        <Button type="button" variant="ghost" className="min-h-11" disabled={busy || !directUrl.trim() || inspectingUrl !== null}
          onClick={() => { setEmbedTarget(null); void inspectUrl(directUrl.trim(), true); }}>
          {inspectingUrl === directUrl.trim() ? "Inspecting…" : "Inspect"}
        </Button>
        <Button type="submit" variant="outline" className="min-h-11" disabled={busy || !directUrl.trim()}>
          Save &amp; re-embed
        </Button>
      </form>

      {directInspect && renderInspectPanel(
        directInspect,
        directUrl.trim(),
        directInspect.kind === "video" ? directInspect.videoId : directInspect.items[0]?.videoId ?? null,
      )}

      <form className="grid items-end gap-2 sm:grid-cols-[minmax(0,1fr)_auto]"
        onSubmit={(event) => { event.preventDefault(); void search(); }}>
        <Field id="album-youtube-query" label="Search query (playlists first, then videos)">
          <Input id="album-youtube-query" type="search" className="h-11" value={query}
            maxLength={200} disabled={busy} onChange={(event) => setQuery(event.target.value)} />
        </Field>
        <Button type="submit" className="min-h-11" disabled={busy || !query.trim()}>
          {action === "search" ? "Searching…" : "Search YouTube"}
        </Button>
      </form>

      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div role="status" className="text-sm text-muted-foreground empty:hidden">
        {notice || (results?.length === 0 ? "No playlists or videos found. Try a different search." : "")}
      </div>

      {results && results.length > 0 && (
        <table role="table" className="block w-full border-y border-border text-sm sm:table sm:table-fixed"
          aria-label="YouTube search results">
          <colgroup className="hidden sm:table-column-group">
            <col />
            <col className="w-24" />
            <col className="w-28" />
            <col className="w-40" />
          </colgroup>
          <thead role="rowgroup" className="sr-only text-xs text-muted-foreground sm:not-sr-only">
            <tr role="row">
              <th scope="col" className="py-2 pr-1 text-left font-medium">Title &amp; channel</th>
              <th scope="col" className="py-2 pr-1 text-right font-medium">Length</th>
              <th scope="col" className="py-2 text-center font-medium">Preview</th>
              <th scope="col" className="py-2 text-center font-medium">Action</th>
            </tr>
          </thead>
          <tbody role="rowgroup" className="block sm:table-row-group">
            {results.map((item) => {
              const rowKey = item.kind === "playlist" ? `pl:${item.playlistId}` : `vid:${item.videoId}`;
              const expanded = previewKey === rowKey;
              const selected = sourceUrl === item.url;
              const inspected = inspectByUrl[item.url];
              return (
                <Fragment key={rowKey}>
                  <tr role="row" className={cn(
                    "grid grid-cols-[minmax(0,1fr)_4rem_7.5rem] items-center gap-x-1.5 border-b border-border p-2 last:border-b-0",
                    "sm:table-row sm:border-t sm:border-b-0 sm:p-0",
                    selected && "bg-accent",
                  )}>
                    <th role="rowheader" scope="row" className="col-span-3 text-left font-medium [overflow-wrap:anywhere] sm:py-2 sm:pr-1">
                      <span className="inline-flex flex-wrap items-center gap-1.5">
                        {item.kind === "playlist" && (
                          <span className="inline-flex items-center gap-1 rounded bg-primary/15 px-1.5 py-0.5 text-[11px] font-medium text-primary">
                            <ListMusic className="size-3" aria-hidden />Playlist
                          </span>
                        )}
                        <span>{item.title}</span>
                      </span>
                      {item.channel && <span className="block text-xs font-normal text-muted-foreground">{item.channel}</span>}
                    </th>
                    <td role="cell" className="text-left text-xs tabular-nums text-muted-foreground sm:py-2 sm:pr-1 sm:text-right sm:text-sm">
                      {item.kind === "playlist"
                        ? (item.trackCount ? `${item.trackCount} tracks` : "Playlist")
                        : formatDuration(item.durationSeconds)}
                    </td>
                    <td role="cell" className="text-center sm:py-1">
                      <Button type="button" variant="ghost" size="sm" className="min-h-11 min-w-16 px-2"
                        aria-expanded={expanded} aria-controls={expanded ? `youtube-preview-${rowKey}` : undefined}
                        aria-label={`${expanded ? "Close preview of" : "Preview"} ${item.title}`}
                        onClick={() => {
                          if (expanded) {
                            setPreviewKey(null);
                            setEmbedTarget(null);
                          } else {
                            setPreviewKey(rowKey);
                            setEmbedTarget(item.videoId ? { videoId: item.videoId } : null);
                            void inspectUrl(item.url);
                          }
                        }}>
                        {expanded ? "Close" : "Preview"}
                      </Button>
                    </td>
                    <td role="cell" className="text-center sm:py-1">
                      {selected ? (
                        <span className="text-xs font-medium text-primary sm:text-sm">Selected</span>
                      ) : (
                        <Button type="button" variant="outline" size="sm"
                          className="min-h-11 px-2 sm:px-3"
                          aria-label={`Select and embed ${item.title}`}
                          disabled={busy} onClick={() => void save(item.url, inspected)}>
                          Select &amp; embed
                        </Button>
                      )}
                    </td>
                  </tr>
                  {expanded && (
                    <tr role="row" id={`youtube-preview-${rowKey}`} className="block sm:table-row">
                      <td role="cell" colSpan={4} className="block pb-3 sm:table-cell">
                        {renderInspectPanel(inspected, item.url, item.videoId)}
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      )}
    </section>
  );
}
