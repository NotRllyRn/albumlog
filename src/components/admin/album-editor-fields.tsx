"use client";

import { ArrowDown, ArrowUp, ChevronDown, Pause, Play, Plus, Star, Trash2 } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import Markdown from "react-markdown";

import { providerLabels, type DraftLink, type DraftTrack } from "@/components/admin/album-draft";
import { Field } from "@/components/admin/cms-controls";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";

const ratingPresets = [50, 60, 70, 75, 80, 85, 90, 95, 100];

export function AlbumLinksField({ label, singular, items, lock, ordered, onAdd, onChange }: {
  label: string;
  singular: string;
  items: DraftLink[];
  lock?: ReactNode;
  ordered?: boolean;
  onAdd: () => void;
  onChange: (items: DraftLink[]) => void;
}) {
  function move(index: number, offset: number) {
    const reordered = [...items];
    const [item] = reordered.splice(index, 1);
    reordered.splice(index + offset, 0, item);
    onChange(reordered);
  }

  return (
    <Field label={label} lock={lock}>
      {items.length > 0 && (
        <ul className="divide-y divide-border">
          {items.map((item, index) => (
            <li key={item.key} className="flex min-w-0 items-center gap-1">
              {item.id ? (
                <span className="min-w-0 flex-1 break-words">{item.name}</span>
              ) : (
                <Input aria-label={`New ${singular} ${index + 1}`} className="h-11 min-w-0 flex-1"
                  value={item.name} onChange={(event) => onChange(items.map((link) => (
                    link.key === item.key ? { ...link, name: event.target.value } : link
                  )))} />
              )}
              {ordered && (
                <>
                  <Button type="button" variant="ghost" size="icon" className="size-11"
                    aria-label={`Move ${singular} ${index + 1} up`} disabled={index === 0} onClick={() => move(index, -1)}>
                    <ArrowUp aria-hidden />
                  </Button>
                  <Button type="button" variant="ghost" size="icon" className="size-11"
                    aria-label={`Move ${singular} ${index + 1} down`} disabled={index === items.length - 1}
                    onClick={() => move(index, 1)}>
                    <ArrowDown aria-hidden />
                  </Button>
                </>
              )}
              <Button type="button" variant="ghost" size="icon" className="size-11"
                aria-label={`Remove ${singular} ${index + 1}`}
                onClick={() => onChange(items.filter((link) => link.key !== item.key))}>
                <Trash2 aria-hidden />
              </Button>
            </li>
          ))}
        </ul>
      )}
      <Button type="button" variant="outline" className="mt-1 min-h-11 justify-self-start"
        onClick={onAdd}>
        <Plus aria-hidden />Add {singular}
      </Button>
    </Field>
  );
}

export function LastfmListenersField({ value, lock, onChange }: {
  value: number | string | null;
  lock?: ReactNode;
  onChange: (value: number | null) => void;
}) {
  return (
    <Field id="album-lastfm-listeners" label={providerLabels.lastfmPlaycount} lock={lock}>
      <Input id="album-lastfm-listeners" type="number" min={0} max={Number.MAX_SAFE_INTEGER} step={1}
        value={value ?? ""} className="h-11" onChange={(event) => {
          const { value, validity } = event.currentTarget;
          if (!validity.badInput) onChange(value === "" ? null : Number(value));
        }} />
    </Field>
  );
}

export function RatingField({ rating, onChange }: { rating: number | null; onChange: (rating: number | null) => void }) {
  return (
    <Field id="rating-slider" label="Rating">
      <div className="flex items-center gap-3">
        <input
          id="rating-slider" type="range" min={0} max={100} step={1}
          className="h-11 min-w-0 flex-1 accent-primary"
          value={rating ?? 0}
          aria-valuetext={rating === null ? "Unrated" : `${rating} out of 100`}
          onChange={(event) => onChange(Number(event.target.value))}
        />
        <label htmlFor="rating-number" className="sr-only">Rating out of 100</label>
        <Input
          type="number" id="rating-number" min={0} max={100} step={1} placeholder="–"
          value={rating ?? ""} className="h-11 w-20 font-mono tabular-nums"
          onChange={(event) => {
            const { value, validity } = event.currentTarget;
            if (!validity.badInput) onChange(value === "" ? null : Number(value));
          }}
        />
        <span className="font-mono text-muted-foreground">/ 100</span>
      </div>
      <div className="mt-2 grid grid-cols-3 gap-1.5 xl:grid-cols-9">
        {ratingPresets.map((value) => (
          <Button
            key={value}
            type="button"
            variant={rating === value ? "default" : "outline"}
            aria-pressed={rating === value}
            className="min-h-11 px-1 font-mono tabular-nums"
            onClick={() => onChange(value)}
          >{value}</Button>
        ))}
      </div>
      {rating !== null && (
        <Button type="button" variant="ghost" className="mt-1 min-h-11 justify-self-start" onClick={() => onChange(null)}>
          Clear rating
        </Button>
      )}
    </Field>
  );
}

export function ReviewField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const [preview, setPreview] = useState(false);

  return (
    <div>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <label className="font-medium" htmlFor={preview ? undefined : "review-body"}>Review</label>
        <div className="admin-segment inline-flex" role="group" aria-label="Markdown editor">
          <Button type="button" variant="ghost" aria-pressed={!preview} onClick={() => setPreview(false)}>Write</Button>
          <Button type="button" variant="ghost" aria-pressed={preview} onClick={() => setPreview(true)}>Preview</Button>
        </div>
      </div>
      {preview ? (
        <div className="admin-markdown min-h-40 rounded-md border border-input px-3 py-2 break-words">
          {value.trim() ? <Markdown skipHtml>{value}</Markdown> : <p className="text-muted-foreground">No review yet.</p>}
        </div>
      ) : (
        <Textarea
          id="review-body" rows={7} value={value} className="leading-relaxed"
          onChange={(event) => onChange(event.target.value)}
        />
      )}
    </div>
  );
}

export function TracklistField({ items, lock, onAdd, onEdit, onHighlight, onRemove }: {
  items: DraftTrack[];
  lock?: ReactNode;
  onAdd: () => void;
  onEdit: (key: string, change: Partial<DraftTrack>) => void;
  onHighlight: (key: string) => void;
  onRemove: (key: string) => void;
}) {
  const highlighted = items.filter((track) => track.highlight).length;
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [playingKey, setPlayingKey] = useState<string | null>(null);

  useEffect(() => {
    const el = audioRef.current;
    return () => {
      el?.pause();
    };
  }, []);

  function togglePreview(track: DraftTrack) {
    const el = audioRef.current;
    if (!el || !track.previewUrl) return;
    if (playingKey === track.key && !el.paused) {
      el.pause();
      setPlayingKey(null);
      return;
    }
    if (el.getAttribute("src") !== track.previewUrl) {
      el.src = track.previewUrl;
    }
    setPlayingKey(track.key);
    void el.play().catch(() => setPlayingKey(null));
  }

  return (
    <section className="min-w-0 space-y-2">
      <audio
        ref={audioRef}
        preload="none"
        onEnded={() => setPlayingKey(null)}
        onPause={() => setPlayingKey((cur) => (audioRef.current?.paused ? null : cur))}
      />
      <div className="flex min-h-11 items-center justify-between gap-2">
        <h2 className="text-lg font-semibold">Tracklist</h2>
        <div className="flex items-center gap-1.5">
          {highlighted > 0 && <span className="text-xs text-muted-foreground">{highlighted} starred</span>}
          {lock}
        </div>
      </div>
      {items.length > 0 && (
        <ol className="divide-y divide-border">
          {items.map((track) => {
            const label = track.title || `track ${track.trackNumber}`;
            const isPlaying = playingKey === track.key;
            const hasVectors = Boolean(track.hasEffnetVec || track.hasClapVec);
            return (
              <li key={track.key} className="grid grid-cols-[2rem_minmax(0,1fr)_auto] items-start gap-1 py-2">
                <span className="pt-3 text-center font-mono text-xs tabular-nums text-muted-foreground">
                  {track.discNumber > 1 ? `${track.discNumber}.` : ""}{track.trackNumber}
                </span>
                <div className="min-w-0">
                  <Input
                    value={track.title}
                    aria-label={`Disc ${track.discNumber}, track ${track.trackNumber} title`}
                    placeholder="Track title"
                    className="h-11"
                    onChange={(event) => onEdit(track.key, { title: event.target.value })}
                  />
                  <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px]">
                    <span className={cn(
                      "rounded px-1.5 py-0.5 font-mono",
                      track.hasEffnetVec ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300" : "bg-muted text-muted-foreground",
                    )}>
                      EffNet {track.hasEffnetVec ? "✓" : "—"}
                    </span>
                    <span className={cn(
                      "rounded px-1.5 py-0.5 font-mono",
                      track.hasClapVec ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300" : "bg-muted text-muted-foreground",
                    )}>
                      CLAP {track.hasClapVec ? "✓" : "—"}
                    </span>
                    {track.previewUrl ? (
                      <span className="rounded bg-primary/10 px-1.5 py-0.5 text-primary">Preview saved</span>
                    ) : (
                      <span className="rounded bg-muted px-1.5 py-0.5 text-muted-foreground">No preview</span>
                    )}
                    {track.bpm !== null && (
                      <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-foreground">{Math.round(track.bpm)} BPM</span>
                    )}
                    {track.musicalKey && (
                      <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-foreground">{track.musicalKey}</span>
                    )}
                    {track.loudnessDb !== null && (
                      <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-muted-foreground">{track.loudnessDb.toFixed(1)} dB</span>
                    )}
                    {track.spotifyLiked && <span className="rounded bg-accent px-1.5 py-0.5 text-primary">Liked</span>}
                  </div>
                  <details>
                    <summary className="flex min-h-10 w-fit items-center gap-1.5 text-xs text-muted-foreground">
                      <ChevronDown size={14} aria-hidden />Track details
                    </summary>
                    <div className="grid grid-cols-2 gap-2 pb-2">
                      {([
                        ["discNumber", "Disc", 1],
                        ["trackNumber", "Track number", 1],
                        ["durationMs", "Length (ms)", 0],
                      ] as const).map(([field, title, min]) => (
                        <Field key={field} id={`${track.key}-${field}`} label={title}>
                          <Input
                            id={`${track.key}-${field}`} type="number" min={min} className="h-11"
                            value={track[field] ?? ""}
                            onChange={(event) => onEdit(track.key, {
                              [field]: event.target.value === "" ? (min === 0 ? null : 0) : Number(event.target.value),
                            })}
                          />
                        </Field>
                      ))}
                      <label className="flex min-h-11 items-center gap-2 self-end">
                        <input
                          type="checkbox" className="size-4 accent-primary" checked={track.explicit}
                          onChange={(event) => onEdit(track.key, { explicit: event.target.checked })}
                        />
                        Explicit
                      </label>
                      <Field id={`${track.key}-spotify`} label="Spotify ID">
                        <Input
                          id={`${track.key}-spotify`} className="h-11" value={track.spotifyId ?? ""}
                          onChange={(event) => onEdit(track.key, { spotifyId: event.target.value || null })}
                        />
                      </Field>
                      <Field id={`${track.key}-preview`} label="Preview URL">
                        <Input
                          id={`${track.key}-preview`} className="h-11" value={track.previewUrl ?? ""}
                          onChange={(event) => onEdit(track.key, { previewUrl: event.target.value || null })}
                        />
                      </Field>
                      <div className="col-span-2 space-y-1 rounded border border-border bg-muted/20 p-2 text-[11px] text-muted-foreground">
                        <div className="flex flex-wrap gap-x-4 gap-y-1">
                          <span>Deezer rank: <strong className="text-foreground">{track.deezerRank ?? "—"}</strong></span>
                          <span>Last.fm listeners: <strong className="text-foreground">{track.lastfmListeners ?? "—"}</strong></span>
                          <span>Last.fm plays: <strong className="text-foreground">{track.lastfmPlaycount ?? "—"}</strong></span>
                          <span>BPM: <strong className="text-foreground">{track.bpm ?? "—"}</strong></span>
                          <span>Key: <strong className="text-foreground">{track.musicalKey ?? "—"}</strong></span>
                          <span>Loudness: <strong className="text-foreground">{track.loudnessDb !== null ? `${track.loudnessDb} dB` : "—"}</strong></span>
                        </div>
                        {track.audioFeatures && (
                          <pre className="max-h-32 overflow-auto rounded border border-border bg-background p-1.5 font-mono text-[10px]">
                            {JSON.stringify(track.audioFeatures, null, 2)}
                          </pre>
                        )}
                        {hasVectors && (
                          <div className="space-y-0.5 font-mono break-all">
                            {track.effnetVecPreview && <div><strong className="text-foreground">EffNet:</strong> {track.effnetVecPreview}…</div>}
                            {track.clapVecPreview && <div><strong className="text-foreground">CLAP:</strong> {track.clapVecPreview}…</div>}
                          </div>
                        )}
                      </div>
                    </div>
                  </details>
                </div>
                <div className="flex">
                  {track.previewUrl && (
                    <Button
                      type="button" variant="ghost" size="icon" aria-pressed={isPlaying}
                      aria-label={`${isPlaying ? "Pause" : "Play"} preview for ${label}`}
                      className={cn("size-11", isPlaying && "text-primary")}
                      onClick={() => togglePreview(track)}
                    >
                      {isPlaying ? <Pause aria-hidden /> : <Play aria-hidden />}
                    </Button>
                  )}
                  <Button
                    type="button" variant="ghost" size="icon" aria-pressed={track.highlight}
                    aria-label={`Highlight ${label}`} className="size-11"
                    onClick={() => onHighlight(track.key)}
                  >
                    <Star aria-hidden className={cn(track.highlight && "fill-current text-[var(--admin-amber)]")} />
                  </Button>
                  <Button
                    type="button" variant="ghost" size="icon" aria-label={`Remove ${label}`}
                    className="size-11 text-muted-foreground hover:text-destructive" onClick={() => onRemove(track.key)}
                  >
                    <Trash2 aria-hidden />
                  </Button>
                </div>
              </li>
            );
          })}
        </ol>
      )}
      <Button type="button" variant="outline" className="min-h-11" disabled={items.length >= 500} onClick={onAdd}>
        <Plus aria-hidden />Add track
      </Button>
    </section>
  );
}
