"use client";

import { ChevronDown, RotateCcw } from "lucide-react";
import { useState } from "react";

import { cmsRequest } from "@/components/admin/cms-controls";
import { Button } from "@/components/ui/button";
import type { AlbumDetail } from "@/lib/admin-cms";
import { cn } from "@/lib/utils";

function formatIso(iso: string | null) {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toISOString().replace("T", " ").slice(0, 19) + " UTC";
}

function formatNum(value: number | string | null) {
  if (value === null || value === "") return "—";
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n.toLocaleString() : String(value);
}

const jobStatusTone: Record<string, string> = {
  completed: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
  running: "bg-sky-500/15 text-sky-700 dark:text-sky-300",
  pending: "bg-amber-500/15 text-amber-800 dark:text-amber-300",
  failed: "bg-destructive/15 text-destructive",
};

export function AlbumStatusPanel({
  album,
  disabled,
}: {
  album: AlbumDetail;
  disabled: boolean;
}) {
  const [jobs, setJobs] = useState(album.jobs);
  const [retrying, setRetrying] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  const latestEmbed = jobs.find((j) => j.type === "embed_audio") ?? null;
  const embeddedTrackCount = album.tracks.filter((t) => t.hasEffnetVec || t.hasClapVec).length;
  const previewTrackCount = album.tracks.filter((t) => Boolean(t.previewUrl)).length;

  async function retryEmbed() {
    if (retrying || disabled) return;
    setRetrying(true);
    setError("");
    setNotice("");
    try {
      await cmsRequest<{ retried: number; queued?: boolean }>("/api/admin/jobs/retry", "POST", { albumId: album.id });
      const now = new Date().toISOString();
      setJobs((prev) => {
        const idx = prev.findIndex((j) => j.type === "embed_audio");
        if (idx >= 0) {
          return prev.map((j, i) => (
            i === idx ? { ...j, status: "pending", attempts: 0, lastError: null, updatedAt: now } : j
          ));
        }
        return [{
          id: "queued",
          type: "embed_audio",
          status: "pending",
          attempts: 0,
          lastError: null,
          runAfter: now,
          createdAt: now,
          updatedAt: now,
        }, ...prev];
      });
      setNotice("Audio embedding queued.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not queue audio embedding.");
    } finally {
      setRetrying(false);
    }
  }

  const vectors = [
    { label: "EffNet (1280d)", present: album.hasEffnetVec, preview: album.effnetVecPreview },
    { label: "CLAP (512d)", present: album.hasClapVec, preview: album.clapVecPreview },
    { label: "Metadata (384d)", present: album.hasMetadataVec, preview: album.metadataVecPreview },
    { label: "MERT (768d)", present: album.hasMertVec, preview: album.mertVecPreview },
  ];

  return (
    <section className="admin-editor-panel mb-4 space-y-3" aria-labelledby="album-status-panel-title">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
        <div className="flex flex-wrap items-center gap-2">
          <h2 id="album-status-panel-title" className="admin-display text-3xl">Status &amp; saved data</h2>
          {latestEmbed ? (
            <span className={cn("admin-cms-chip", jobStatusTone[latestEmbed.status] ?? "bg-muted")}>
              Embed: {latestEmbed.status}{latestEmbed.status === "failed" ? ` (${latestEmbed.attempts}/3)` : ""}
            </span>
          ) : (
            <span className="admin-cms-chip bg-muted text-muted-foreground">Embed: not queued</span>
          )}
        </div>
        <Button
          type="button"
          variant="outline"
          className="min-h-11"
          disabled={disabled || retrying || latestEmbed?.status === "running"}
          onClick={() => void retryEmbed()}
        >
          <RotateCcw aria-hidden className="size-4" />
          {retrying ? "Queueing…" : latestEmbed?.status === "failed" ? "Retry embedding" : "Re-embed audio"}
        </Button>
      </header>

      {latestEmbed?.lastError && (
        <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive break-words">
          <strong>Last embed error ({formatIso(latestEmbed.updatedAt)}):</strong> {latestEmbed.lastError}
        </p>
      )}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {notice && <p role="status" className="text-sm text-muted-foreground">{notice}</p>}

      <div className="flex flex-wrap items-center gap-2 text-xs">
        {vectors.map((vec) => (
          <span
            key={vec.label}
            title={vec.preview ? `${vec.preview}…` : "Not computed"}
            className={cn(
              "admin-cms-chip",
              vec.present ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300" : "bg-muted text-muted-foreground",
            )}
          >
            {vec.label}: {vec.present ? "✓" : "—"}
          </span>
        ))}
        <span className="admin-cms-chip bg-muted text-muted-foreground">
          Track vectors: {embeddedTrackCount}/{album.tracks.length}
        </span>
        <span className="admin-cms-chip bg-muted text-muted-foreground">
          Track previews: {previewTrackCount}/{album.tracks.length}
        </span>
      </div>

      <details className="border-t border-border pt-2">
        <summary className="flex min-h-10 cursor-pointer items-center gap-1.5 text-sm font-medium text-muted-foreground hover:text-foreground">
          <ChevronDown size={16} aria-hidden />
          Inspect all saved fields, vectors &amp; job history ({jobs.length} {jobs.length === 1 ? "job" : "jobs"})
        </summary>
        <div className="mt-3 space-y-4 text-xs">
          <dl className="grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-3 lg:grid-cols-4">
            <div><dt className="text-muted-foreground">Album ID</dt><dd className="font-mono break-all">{album.id}</dd></div>
            <div><dt className="text-muted-foreground">Slug</dt><dd className="font-mono break-all">{album.slug}</dd></div>
            <div><dt className="text-muted-foreground">Deezer fans</dt><dd className="tabular-nums">{formatNum(album.deezerFans)}</dd></div>
            <div><dt className="text-muted-foreground">Record label</dt><dd className="break-words">{album.recordLabel ?? "—"}</dd></div>
            <div><dt className="text-muted-foreground">Original release year</dt><dd className="tabular-nums">{album.originalReleaseYear ?? "—"}</dd></div>
            <div><dt className="text-muted-foreground">Last.fm listeners</dt><dd className="tabular-nums">{formatNum(album.lastfmListeners)}</dd></div>
            <div><dt className="text-muted-foreground">Last.fm playcount</dt><dd className="tabular-nums">{formatNum(album.lastfmPlaycount)}</dd></div>
            <div><dt className="text-muted-foreground">Listen count</dt><dd className="tabular-nums">{album.listenCount}</dd></div>
            <div><dt className="text-muted-foreground">First listened</dt><dd className="tabular-nums">{formatIso(album.firstListenedAt)}</dd></div>
            <div><dt className="text-muted-foreground">Last listened</dt><dd className="tabular-nums">{formatIso(album.lastListenedAt)}</dd></div>
            <div><dt className="text-muted-foreground">Avg track length</dt><dd className="tabular-nums">{album.avgTrackMs ? `${Math.round(album.avgTrackMs / 1000)}s` : "—"}</dd></div>
            <div><dt className="text-muted-foreground">WP Post ID</dt><dd className="font-mono">{album.wpPostId ?? "—"}</dd></div>
            <div><dt className="text-muted-foreground">Created</dt><dd className="tabular-nums">{formatIso(album.createdAt)}</dd></div>
            <div><dt className="text-muted-foreground">Updated</dt><dd className="tabular-nums">{formatIso(album.updatedAt)}</dd></div>
            <div><dt className="text-muted-foreground">Empty discovery fetched</dt><dd className="tabular-nums">{formatIso(album.emptyDiscoveryFetchedAt)}</dd></div>
          </dl>

          {album.audioFeatures && (
            <div className="space-y-1">
              <h3 className="font-medium text-muted-foreground">Audio features (Essentia DSP + EffNet heads)</h3>
              <pre className="max-h-40 overflow-auto rounded border border-border bg-background p-2 font-mono text-[11px]">
                {JSON.stringify(album.audioFeatures, null, 2)}
              </pre>
            </div>
          )}

          {vectors.some((v) => v.preview) && (
            <div className="space-y-1">
              <h3 className="font-medium text-muted-foreground">Album vector previews</h3>
              {vectors.filter((v) => v.preview).map((v) => (
                <div key={v.label} className="font-mono text-[11px] break-all text-muted-foreground">
                  <strong className="text-foreground">{v.label}:</strong> {v.preview}…
                </div>
              ))}
            </div>
          )}

          {jobs.length > 0 && (
            <div className="space-y-1">
              <h3 className="font-medium text-muted-foreground">Recent jobs</h3>
              <ul className="divide-y divide-border rounded border border-border bg-background">
                {jobs.map((job) => (
                  <li key={job.id} className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5">
                    <span className="font-mono">{job.type}</span>
                    <span className={cn("admin-cms-chip", jobStatusTone[job.status] ?? "bg-muted")}>
                      {job.status} ({job.attempts})
                    </span>
                    <span className="tabular-nums text-muted-foreground">{formatIso(job.updatedAt)}</span>
                    {job.lastError && <p className="w-full text-destructive break-words">{job.lastError}</p>}
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <h3 className="mb-1 font-medium text-muted-foreground">provider_meta</h3>
              <pre className="max-h-40 overflow-auto rounded border border-border bg-background p-2 font-mono text-[11px]">
                {JSON.stringify(album.providerMeta, null, 2)}
              </pre>
            </div>
            <div>
              <h3 className="mb-1 font-medium text-muted-foreground">locked_fields</h3>
              <pre className="max-h-40 overflow-auto rounded border border-border bg-background p-2 font-mono text-[11px]">
                {JSON.stringify(album.lockedFields, null, 2)}
              </pre>
            </div>
          </div>
        </div>
      </details>
    </section>
  );
}
