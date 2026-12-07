"use client";

import { Fragment, useState } from "react";

import { cmsRequest, Field } from "@/components/admin/cms-controls";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import type { YouTubeSearchResult } from "@/lib/youtube";

function formatDuration(seconds: number | null) {
  if (seconds === null) return "—";
  const whole = Math.floor(seconds);
  const minutes = Math.floor(whole / 60);
  const remainder = String(whole % 60).padStart(2, "0");
  if (minutes < 60) return `${minutes}:${remainder}`;
  return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}:${remainder}`;
}

export function YouTubeAudioPicker({
  endpoint, initialQuery, initialAudioSourceUrl, disabled,
}: {
  endpoint: string;
  initialQuery: string;
  initialAudioSourceUrl: string | null;
  disabled: boolean;
}) {
  const [query, setQuery] = useState(initialQuery.slice(0, 200));
  const [sourceUrl, setSourceUrl] = useState(initialAudioSourceUrl);
  const [directUrl, setDirectUrl] = useState("");
  const [results, setResults] = useState<YouTubeSearchResult[] | null>(null);
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [action, setAction] = useState<"search" | "save" | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const busy = disabled || action !== null;

  async function search() {
    if (busy || !query.trim()) return;
    setAction("search");
    setError("");
    setNotice("");
    setResults(null);
    setPreviewId(null);
    try {
      const data = await cmsRequest<{ results: YouTubeSearchResult[] }>(`${endpoint}/youtube-search`, "POST", { query });
      setResults(data.results);
    } catch (error) {
      setError(error instanceof Error ? error.message : "Couldn’t search YouTube.");
    } finally {
      setAction(null);
    }
  }

  async function save(url: string | null) {
    if (busy) return;
    setAction("save");
    setError("");
    setNotice("");
    try {
      const result = await cmsRequest<{ audioSourceUrl: string | null; queued: boolean }>(
        `${endpoint}/audio-source`, "POST", { url },
      );
      setSourceUrl(result.audioSourceUrl);
      setDirectUrl("");
      setNotice(result.queued ? "Saved and queued audio embedding" : "Audio source cleared");
    } catch (error) {
      setError(error instanceof Error ? error.message : "Couldn’t save the audio source.");
    } finally {
      setAction(null);
    }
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

      <form className="grid items-end gap-2 sm:grid-cols-[minmax(0,1fr)_auto]"
        onSubmit={(event) => { event.preventDefault(); void save(directUrl.trim()); }}>
        <Field id="album-audio-source-url" label="YouTube video URL">
          <Input id="album-audio-source-url" type="url" className="h-11" value={directUrl}
            required maxLength={2048} disabled={busy} onChange={(event) => setDirectUrl(event.target.value)} />
        </Field>
        <Button type="submit" variant="outline" className="min-h-11" disabled={busy || !directUrl.trim()}>
          Save &amp; re-embed
        </Button>
      </form>

      <form className="grid items-end gap-2 sm:grid-cols-[minmax(0,1fr)_auto]"
        onSubmit={(event) => { event.preventDefault(); void search(); }}>
        <Field id="album-youtube-query" label="Search query">
          <Input id="album-youtube-query" type="search" className="h-11" value={query}
            maxLength={200} disabled={busy} onChange={(event) => setQuery(event.target.value)} />
        </Field>
        <Button type="submit" className="min-h-11" disabled={busy || !query.trim()}>
          {action === "search" ? "Searching…" : "Search YouTube"}
        </Button>
      </form>

      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div role="status" className="text-sm text-muted-foreground empty:hidden">
        {notice || (results?.length === 0 ? "No videos found. Try a different search." : "")}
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
              <th scope="col" className="py-2 pr-1 text-right font-medium">Duration</th>
              <th scope="col" className="py-2 text-center font-medium">Preview</th>
              <th scope="col" className="py-2 text-center font-medium">Action</th>
            </tr>
          </thead>
          <tbody role="rowgroup" className="block sm:table-row-group">
            {results.map((video) => {
              const expanded = previewId === video.videoId;
              const selected = sourceUrl === video.url;
              return (
                <Fragment key={video.videoId}>
                  <tr role="row" className={cn(
                    "grid grid-cols-[minmax(0,1fr)_4rem_7.5rem] items-center gap-x-1.5 border-b border-border p-2 last:border-b-0",
                    "sm:table-row sm:border-t sm:border-b-0 sm:p-0",
                    selected && "bg-accent",
                  )}>
                    <th role="rowheader" scope="row" className="col-span-3 text-left font-medium [overflow-wrap:anywhere] sm:py-2 sm:pr-1">
                      {video.title}
                      {video.channel && <span className="block text-xs font-normal text-muted-foreground">{video.channel}</span>}
                    </th>
                    <td role="cell" className="text-left text-xs tabular-nums text-muted-foreground sm:py-2 sm:pr-1 sm:text-right sm:text-sm">
                      {formatDuration(video.durationSeconds)}
                    </td>
                    <td role="cell" className="text-center sm:py-1">
                      <Button type="button" variant="ghost" size="sm" className="min-h-11 min-w-16 px-2"
                        aria-expanded={expanded} aria-controls={expanded ? `youtube-preview-${video.videoId}` : undefined}
                        aria-label={`${expanded ? "Close preview of" : "Preview"} ${video.title}`}
                        onClick={() => setPreviewId(expanded ? null : video.videoId)}>
                        {expanded ? "Close" : "Preview"}
                      </Button>
                    </td>
                    <td role="cell" className="text-center sm:py-1">
                      {selected ? (
                        <span className="text-xs font-medium text-primary sm:text-sm">Selected</span>
                      ) : (
                        <Button type="button" variant="outline" size="sm"
                          className="min-h-11 px-2 sm:px-3"
                          aria-label={`Select and embed ${video.title}`}
                          disabled={busy} onClick={() => void save(video.url)}>
                          Select &amp; embed
                        </Button>
                      )}
                    </td>
                  </tr>
                  {expanded && (
                    <tr role="row" id={`youtube-preview-${video.videoId}`} className="block sm:table-row">
                      <td role="cell" colSpan={4} className="block pb-3 sm:table-cell">
                        <iframe
                          title={`YouTube preview of ${video.title}`}
                          src={`https://www.youtube-nocookie.com/embed/${video.videoId}`}
                          width="320" height="180"
                          className="aspect-video h-auto max-w-full rounded-md"
                          loading="lazy"
                          referrerPolicy="strict-origin-when-cross-origin"
                          allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                          allowFullScreen
                        />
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
