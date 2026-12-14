"use client";

import { ArrowRight, Check, ChevronDown, ChevronRight, Disc3, LockKeyhole, Pause, Play, RotateCcw, Send } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition, type ReactNode } from "react";

import { AdminArtwork } from "@/components/admin/admin-artwork";
import { TrackVinylDialog } from "@/components/admin/track-vinyl-dialog";
import { Button } from "@/components/ui/button";
import { adminLoginPath } from "@/lib/admin-path";
import type { AdminDashboardData } from "@/lib/admin-dashboard";
import { mediaUrl } from "@/lib/media-path";
import { cn } from "@/lib/utils";
import { formatTrackSlot, groupTracksForDisplay } from "@/lib/vinyl-sides";

type ProgressAlbum = AdminDashboardData["inProgress"][number];
type PendingAlbum = AdminDashboardData["pendingReview"][number];
type PendingArtist = AdminDashboardData["pendingArtistArtwork"][number];

const panel = "rounded-lg border border-border bg-card";
const chip = "inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-muted-foreground";
const lockedChip = "bg-[var(--admin-amber-bg)] text-[var(--admin-amber)]";
const readyChip = "bg-[var(--admin-green-bg)] text-[var(--admin-green)]";
const publishThreshold = 0.9;

const dateFormat = new Intl.DateTimeFormat("en", {
  month: "short", day: "numeric", timeZone: "UTC",
});
const timeFormat = new Intl.DateTimeFormat("en", {
  hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "UTC",
});

function DashboardSection({ title, count, actions, children }: {
  title: string; count: number; actions?: ReactNode; children: ReactNode;
}) {
  return (
    <section className="min-w-0">
      <div className="mb-3 flex flex-wrap items-baseline gap-2.5">
        <h2 className="text-lg font-semibold tracking-tight">{title}</h2>
        <span className="font-mono text-xs tabular-nums text-muted-foreground">{count}</span>
        {actions}
      </div>
      {children}
    </section>
  );
}

function EmptyQueue({ children }: { children: ReactNode }) {
  return <p className={cn(panel, "px-4 py-6 text-sm text-muted-foreground")}>{children}</p>;
}

function WorkerStrip({ summary, jobsByType, backfills, artworkCount }: {
  summary: AdminDashboardData["jobsSummary"];
  jobsByType: AdminDashboardData["jobsByType"];
  backfills: AdminDashboardData["backfills"];
  artworkCount: number;
}) {
  const pollTime = summary.playback?.lastPolledAt;
  const pollLabel = !summary.enabled ? "Off" : summary.live ? "Live" : "Waiting";
  const delayed = summary.enabled && !summary.live;
  const attention = summary.failed > 0 || delayed;
  const activeBackfills = backfills.filter((b) => b.active);
  const audioValue = summary.audioRunning
    ? `${summary.audioRunning} running`
    : activeBackfills.length
      ? `Backfilling (${activeBackfills.length})`
      : summary.audioPending
        ? `${summary.audioPending} queued`
        : "Idle";
  const audioDetail = activeBackfills.length
    ? activeBackfills.map((b) => `${b.label} ${b.processed.toLocaleString()}/${b.total.toLocaleString()}`).join(" · ")
    : `${summary.audioCompleted.toLocaleString()} done, ${summary.audioPending} queued, ${summary.audioFailed} failed`;
  const activeJobTypes = [
    jobsByType.enrich_album.pending + jobsByType.enrich_album.running > 0
      ? `${(jobsByType.enrich_album.pending + jobsByType.enrich_album.running).toLocaleString()} enrich` : null,
    jobsByType.recompute_metadata_vec.pending + jobsByType.recompute_metadata_vec.running > 0
      ? `${(jobsByType.recompute_metadata_vec.pending + jobsByType.recompute_metadata_vec.running).toLocaleString()} metadata` : null,
    jobsByType.embed_audio.pending + jobsByType.embed_audio.running > 0
      ? `${(jobsByType.embed_audio.pending + jobsByType.embed_audio.running).toLocaleString()} audio` : null,
  ].filter(Boolean);
  const cells = [
    {
      label: "Spotify poller",
      value: pollLabel,
      detail: pollTime ? `Polled ${timeFormat.format(pollTime)} UTC` : "No polls yet",
    },
    {
      label: "Audio embedder",
      value: audioValue,
      detail: audioDetail,
    },
    {
      label: "Job queue",
      value: `${summary.pending.toLocaleString()} pending`,
      detail: activeJobTypes.length
        ? `${summary.running} running (${activeJobTypes.join(", ")})${summary.failed ? `, ${summary.failed} failed` : ""}`
        : `${summary.running} running, ${summary.failed} failed`,
    },
    {
      label: "Artwork monitor",
      value: `${artworkCount} to review`,
      detail: summary.lastArtworkCheck
        ? `Checked ${dateFormat.format(summary.lastArtworkCheck)}`
        : "No checks yet",
    },
  ];
  const workerCells = (
    <dl className="grid grid-cols-2 divide-border md:grid-cols-4 md:divide-x">
      {cells.map(({ label, value, detail }) => (
        <div key={label} className="min-w-0 border-t border-border px-3.5 py-3 md:border-t-0">
          <dt className="text-xs text-muted-foreground">{label}</dt>
          <dd className="mt-1 font-mono text-sm tabular-nums">{value}</dd>
          <dd className={cn("mt-0.5 text-xs text-muted-foreground", label === "Job queue" && summary.failed > 0 && "text-destructive")}>
            {detail}
          </dd>
        </div>
      ))}
    </dl>
  );

  return (
    <section aria-label="Background workers">
      <div className={cn(panel, "hidden md:block")}>{workerCells}</div>
      <details open={attention || undefined} className={cn(panel, "group md:hidden")}>
        <summary className="flex min-h-11 list-none items-center gap-2 px-3.5 text-xs font-medium">
          <span aria-hidden className={cn(
            "size-1.5 rounded-full bg-muted-foreground",
            attention ? "bg-[var(--admin-amber)]" : (summary.live || activeBackfills.length > 0) && "bg-[var(--admin-green)]",
          )} />
          {summary.failed ? `${summary.failed} failed ${summary.failed === 1 ? "job" : "jobs"}`
            : delayed ? "Waiting for Spotify poller"
            : activeBackfills.length ? `${activeBackfills.length} backfill${activeBackfills.length === 1 ? "" : "s"} running`
            : summary.enabled ? "Workers healthy" : "Spotify poller off"}
          <span className="ml-auto font-mono text-muted-foreground">{summary.pending.toLocaleString()} queued</span>
          <ChevronDown aria-hidden size={15} className="group-open:rotate-180" />
        </summary>
        {workerCells}
      </details>
    </section>
  );
}

function CoverageStrip({ coverage, jobsByType, backfills, disabled, onEnrichMissing }: {
  coverage: AdminDashboardData["coverage"];
  jobsByType: AdminDashboardData["jobsByType"];
  backfills: AdminDashboardData["backfills"];
  disabled: boolean;
  onEnrichMissing: () => void;
}) {
  const backfillByName = new Map(backfills.map((b) => [b.name, b]));
  const pct = (done: number, total: number) => (total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0);
  const previewsBackfill = backfillByName.get("previews");
  const trackEmbBackfill = backfillByName.get("track_embeddings");
  const audioFeatBackfill = backfillByName.get("audio_features");
  const enrichQueued = jobsByType.enrich_album.pending + jobsByType.enrich_album.running;
  const metaQueued = jobsByType.recompute_metadata_vec.pending + jobsByType.recompute_metadata_vec.running;
  const audioQueued = jobsByType.embed_audio.pending + jobsByType.embed_audio.running;
  const missingEnrichment = Math.max(0, coverage.albums.total - coverage.albums.withLabelOrYear);

  const items: Array<{
    label: string;
    done: number;
    total: number;
    unit: string;
    sub: string;
    badge?: { text: string; active?: boolean };
    action?: ReactNode;
  }> = [
    {
      label: "Stored previews",
      done: coverage.tracks.withStoredPreview,
      total: coverage.tracks.total,
      unit: "tracks",
      sub: `${coverage.albums.withStoredPreviews.toLocaleString()} / ${coverage.albums.total.toLocaleString()} albums`,
      badge: previewsBackfill?.active
        ? { text: `Running ${previewsBackfill.processed.toLocaleString()}/${previewsBackfill.total.toLocaleString()}`, active: true }
        : undefined,
    },
    {
      label: "Album audio vectors",
      done: coverage.albums.withAudioVecs,
      total: coverage.albums.total,
      unit: "albums",
      sub: "EffNet + CLAP",
      badge: audioQueued > 0 ? { text: `${audioQueued.toLocaleString()} queued`, active: true } : undefined,
    },
    {
      label: "Track audio vectors",
      done: coverage.tracks.withAudioVecs,
      total: coverage.tracks.withStoredPreview || coverage.tracks.total,
      unit: "tracks",
      sub: `${coverage.tracks.withStoredPreview.toLocaleString()} tracks with stored audio`,
      badge: trackEmbBackfill?.active
        ? { text: `Running ${trackEmbBackfill.processed.toLocaleString()}/${trackEmbBackfill.total.toLocaleString()}`, active: true }
        : undefined,
    },
    {
      label: "Audio features",
      done: coverage.albums.withAudioFeatures,
      total: coverage.albums.total,
      unit: "albums",
      sub: `${coverage.tracks.withAudioFeatures.toLocaleString()} tracks (BPM, key, moods)`,
      badge: audioFeatBackfill?.active
        ? { text: `Running ${audioFeatBackfill.processed.toLocaleString()}/${audioFeatBackfill.total.toLocaleString()}`, active: true }
        : undefined,
    },
    {
      label: "Label & original year",
      done: coverage.albums.withLabelOrYear,
      total: coverage.albums.total,
      unit: "albums",
      sub: enrichQueued > 0
        ? `${enrichQueued.toLocaleString()} enriching (updates metadata_vec live)`
        : `${missingEnrichment.toLocaleString()} albums missing`,
      badge: enrichQueued > 0 ? { text: `${enrichQueued.toLocaleString()} queued`, active: true } : undefined,
      action: missingEnrichment > 0 && enrichQueued === 0 ? (
        <Button type="button" variant="outline" size="sm" className="h-6 px-2 text-[0.7rem]" disabled={disabled} onClick={onEnrichMissing}>
          Enrich missing
        </Button>
      ) : undefined,
    },
    {
      label: "Metadata vectors",
      done: coverage.albums.withMetadataVec,
      total: coverage.albums.total,
      unit: "albums",
      sub: "Genres, era, label, notes",
      badge: metaQueued > 0 ? { text: `${metaQueued.toLocaleString()} queued`, active: true } : undefined,
    },
  ];

  return (
    <section aria-label="Catalog coverage and backfills">
      <div className="mb-2.5 flex items-baseline justify-between gap-2">
        <h2 className="text-sm font-semibold tracking-tight text-muted-foreground">Catalog coverage &amp; backfills</h2>
        <span className="font-mono text-xs tabular-nums text-muted-foreground">
          {coverage.albums.total.toLocaleString()} albums · {coverage.tracks.total.toLocaleString()} tracks
        </span>
      </div>
      <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
        {items.map((item) => {
          const percent = pct(item.done, item.total);
          return (
            <div key={item.label} className={cn(panel, "flex flex-col gap-2 px-3.5 py-3")}>
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium">{item.label}</span>
                {item.badge ? (
                  <span className={cn(chip, item.badge.active && readyChip, "font-mono text-[0.7rem]")}>
                    {item.badge.active && <span aria-hidden className="size-1.5 rounded-full bg-current" />}
                    {item.badge.text}
                  </span>
                ) : item.action ? (
                  item.action
                ) : (
                  <span className="font-mono text-xs tabular-nums text-muted-foreground">{percent}%</span>
                )}
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted" role="progressbar" aria-label={item.label} aria-valuenow={percent}>
                <div className="h-full rounded-full bg-foreground transition-[width]" style={{ width: `${percent}%` }} />
              </div>
              <div className="flex items-baseline justify-between gap-2 text-xs text-muted-foreground">
                <span className="font-mono tabular-nums text-foreground">
                  {item.done.toLocaleString()} / {item.total.toLocaleString()} <span className="font-sans text-muted-foreground">{item.unit}</span>
                </span>
                <span className="truncate">{item.sub}</span>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

function PendingReviewRow({ album }: { album: PendingAlbum }) {
  const vectorsReady = album.hasMetadataVec && album.hasAudioVecs;
  const vectorLabel = vectorsReady ? "Vectors ready"
    : album.hasMetadataVec ? "Audio vectors pending"
    : album.hasAudioVecs ? "Metadata vector pending" : "Vectors pending";

  return (
    <li>
      <Link
        href={`/admin/albums/${album.id}`}
        className="group grid grid-cols-[2.75rem_minmax(0,1fr)_auto] items-center gap-3 px-3 py-3 transition-colors hover:bg-muted sm:grid-cols-[3.5rem_minmax(0,1fr)_auto] sm:px-4"
      >
        <AdminArtwork url={mediaUrl(album.coverPath) ?? album.coverUrl} className="w-full self-start sm:self-center" />
        <div className="min-w-0">
          <div className="font-semibold break-words">{album.title}</div>
          {album.artistName && <div className="text-sm break-words text-muted-foreground">{album.artistName}</div>}
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs">
            {album.listenCount > 0 && (
              <span className={chip}>
                {album.listenCount === 1 ? "1st listen" : `Relisten #${album.listenCount}`}
              </span>
            )}
            {album.rating !== null && <span className={cn(chip, "font-mono")}>Draft {album.rating}/100</span>}
            {album.lockedFieldCount > 0 && (
              <span className={cn(chip, lockedChip)}><LockKeyhole size={11} aria-hidden />{album.lockedFieldCount} locked</span>
            )}
            <span className={cn(chip, vectorsReady && readyChip)}>{vectorLabel}</span>
            {album.lastListenedAt && (
              <time
                dateTime={album.lastListenedAt.toISOString()}
                className="font-mono tabular-nums text-muted-foreground"
              >{dateFormat.format(album.lastListenedAt)}</time>
            )}
          </div>
        </div>
        <ChevronRight aria-hidden size={17} className="text-muted-foreground group-hover:text-primary" />
      </Link>
    </li>
  );
}

function formatDuration(ms: number | null) {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return "0:00";
  const totalSeconds = Math.floor(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

function CurrentlyPlayingCard({ nowPlaying, disabled, onStartTracking, onPublish }: {
  nowPlaying: NonNullable<AdminDashboardData["nowPlaying"]>;
  disabled: boolean;
  onStartTracking: () => void;
  onPublish: () => void;
}) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, []);

  const polledAtMs = nowPlaying.lastPolledAt ? Date.parse(nowPlaying.lastPolledAt) : NaN;
  const elapsedMs = Number.isFinite(polledAtMs) ? Math.max(0, nowMs - polledAtMs) : 0;
  const livePositionMs = nowPlaying.positionMs != null
    ? Math.min(nowPlaying.durationMs ?? Infinity, nowPlaying.positionMs + elapsedMs)
    : null;
  const skipReason = nowPlaying.shuffleState
    ? "shuffle on"
    : nowPlaying.albumType === "single"
      ? "single / EP"
      : nowPlaying.contextType && nowPlaying.contextType !== "album"
        ? nowPlaying.contextType
        : "non-album context";
  const canPublish = nowPlaying.albumStatus !== "pending_review" && nowPlaying.albumStatus !== "reviewed";
  const pct = nowPlaying.durationMs && livePositionMs != null
    ? Math.min(100, Math.round((livePositionMs / nowPlaying.durationMs) * 100))
    : 0;

  return (
    <section aria-label="Currently playing">
      <div className={cn(panel, "flex flex-col gap-3 p-3.5 sm:flex-row sm:items-center")}>
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <AdminArtwork
            url={mediaUrl(nowPlaying.coverPath) ?? nowPlaying.coverUrl}
            className="w-14 shrink-0"
          />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              <span className={cn(chip, nowPlaying.isAlbumListening ? readyChip : lockedChip)}>
                <span aria-hidden className="size-1.5 rounded-full bg-current" />
                {nowPlaying.isAlbumListening
                  ? (nowPlaying.overridden ? "Tracking (override)" : "Tracking album")
                  : `Not tracking · ${skipReason}`}
              </span>
              {nowPlaying.albumType && (
                <span className={cn(chip, "font-mono uppercase")}>{nowPlaying.albumType}</span>
              )}
              {nowPlaying.durationMs != null && (
                <span className="font-mono tabular-nums text-muted-foreground">
                  {formatDuration(livePositionMs)} / {formatDuration(nowPlaying.durationMs)}
                </span>
              )}
            </div>
            <div className="mt-1 font-semibold break-words">
              {nowPlaying.trackTitle ?? "Unknown track"}
            </div>
            <div className="text-sm break-words text-muted-foreground">
              {[nowPlaying.artistName, nowPlaying.albumTitle].filter(Boolean).join(" — ")}
            </div>
            {nowPlaying.durationMs != null && (
              <div className="mt-2 h-1 w-full overflow-hidden rounded-full bg-muted">
                <div className="h-full rounded-full bg-foreground" style={{ width: `${pct}%` }} />
              </div>
            )}
          </div>
        </div>
        <div className="flex flex-wrap gap-2 sm:shrink-0 sm:flex-col">
          {!nowPlaying.isAlbumListening && (
            <Button
              type="button"
              size="sm"
              className="h-9"
              disabled={disabled}
              onClick={onStartTracking}
            >
              Start tracking
            </Button>
          )}
          {canPublish && (
            <Button
              type="button"
              variant={nowPlaying.isAlbumListening ? "default" : "outline"}
              size="sm"
              className="h-9"
              disabled={disabled}
              onClick={onPublish}
            >
              <Send aria-hidden />Publish
            </Button>
          )}
          {nowPlaying.albumId && (
            <Button type="button" variant="outline" size="sm" className="h-9" asChild>
              <Link href={`/admin/albums/${nowPlaying.albumId}`}>Open album</Link>
            </Button>
          )}
        </div>
      </div>
    </section>
  );
}

function ListeningCard({
  album,
  playback,
  disabled,
  playingPreviewId,
  onTogglePreview,
  onToggleTracks,
  publish,
}: {
  album: ProgressAlbum;
  playback: AdminDashboardData["jobsSummary"]["playback"];
  disabled: boolean;
  playingPreviewId: string | null;
  onTogglePreview: (trackId: string, previewUrl: string) => void;
  onToggleTracks: (trackIds: string[], completed: boolean) => void;
  publish: () => void;
}) {
  const ready = album.completionRatio >= publishThreshold;
  const percentage = Math.floor((album.completionRatio + Number.EPSILON) * 100);
  const nowPlaying = playback?.albumId === album.id && playback.isPlaying;
  const segments = Array.from({ length: album.totalTracks }, (_, i) => album.trackProgress[i] ?? 0);
  const [tracksOpen, setTracksOpen] = useState(album.isVinyl);
  const trackGroups = groupTracksForDisplay(album.tracks);
  const hasAnyPreviews = album.tracks.some((track) => Boolean(track.previewUrl));

  return (
    <article className={cn(panel, "flex min-w-0 flex-col gap-3.5 p-3.5")}>
      <Link href={`/admin/albums/${album.id}`} className="group flex items-start gap-3 rounded-md -m-1 p-1 transition-colors hover:bg-muted">
        <AdminArtwork url={mediaUrl(album.coverPath) ?? album.coverUrl} className="w-14" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <h3 className="font-semibold break-words group-hover:underline">{album.title}</h3>
            {album.isVinyl && (
              <span className={cn(chip, readyChip, "text-[0.7rem] font-medium")}>
                <Disc3 size={11} aria-hidden />Vinyl
              </span>
            )}
            {album.vinylScanStatus && (
              <span className={cn(
                chip,
                album.vinylScanStatus === "error" ? "bg-destructive/15 text-destructive" : lockedChip,
                "text-[0.7rem] font-medium",
              )}>
                {album.vinylScanStatus === "identifying"
                  ? "Scanning sleeve…"
                  : album.vinylScanStatus === "error"
                    ? "Scan failed"
                    : "Pick pressing"}
              </span>
            )}
          </div>
          {album.artistName && <p className="break-words text-muted-foreground">{album.artistName}</p>}
          {nowPlaying && (
            <p className="mt-1 flex items-center gap-1.5 text-xs text-[var(--admin-green)]">
              <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-current" />
              <span className="truncate">{playback.trackTitle ? `Playing ${playback.trackTitle}` : "Now playing"}</span>
            </p>
          )}
        </div>
      </Link>

      {album.tracks.length > 0 && (
        <div className="rounded-md border border-border bg-muted/25">
          <button
            type="button"
            onClick={() => setTracksOpen((open) => !open)}
            className="flex w-full items-center justify-between gap-2 px-2.5 py-2 text-xs font-medium text-muted-foreground hover:text-foreground"
            aria-expanded={tracksOpen}
          >
            <span>
              Tracklist ({album.tracks.filter((t) => t.completed).length}/{album.tracks.length})
            </span>
            <ChevronDown size={14} aria-hidden className={cn("transition-transform", tracksOpen && "rotate-180")} />
          </button>
          {tracksOpen && (
            <div className="max-h-64 space-y-2.5 overflow-y-auto border-t border-border px-2.5 py-2">
              {trackGroups.map((group) => {
                const allDone = group.tracks.every((t) => t.completed);
                const groupIds = group.tracks.map((t) => t.id);
                return (
                  <div key={group.key}>
                    {group.label && (
                      <div className="mb-1 flex items-center justify-between gap-2">
                        <span className="font-mono text-[0.68rem] font-semibold uppercase tracking-wider text-primary">
                          {group.label}
                        </span>
                        <button
                          type="button"
                          disabled={disabled}
                          onClick={() => onToggleTracks(groupIds, !allDone)}
                          className="text-[0.68rem] text-muted-foreground underline-offset-4 hover:text-foreground hover:underline disabled:opacity-50"
                        >
                          {allDone ? `Clear ${group.label}` : `Mark ${group.label} done`}
                        </button>
                      </div>
                    )}
                    <ul className="space-y-1">
                      {group.tracks.map((track) => {
                        const playing = playingPreviewId === track.id;
                        return (
                          <li key={track.id} className="flex items-center gap-2 text-xs">
                            <input
                              type="checkbox"
                              checked={track.completed}
                              disabled={disabled}
                              aria-label={`Mark ${track.title} listened`}
                              onChange={(e) => onToggleTracks([track.id], e.target.checked)}
                              className="size-3.5 shrink-0 rounded border-border"
                            />
                            {track.previewUrl ? (
                              <button
                                type="button"
                                onClick={() => onTogglePreview(track.id, track.previewUrl!)}
                                aria-label={`${playing ? "Pause" : "Play"} 30s preview of ${track.title}`}
                                className={cn(
                                  "grid size-6 shrink-0 place-items-center rounded border border-border bg-background text-muted-foreground transition-colors hover:text-foreground",
                                  playing && "border-primary text-primary",
                                )}
                              >
                                {playing ? <Pause size={11} aria-hidden /> : <Play size={11} aria-hidden />}
                              </button>
                            ) : (
                              <span className="size-6 shrink-0" aria-hidden />
                            )}
                            <span className="w-6 shrink-0 text-right font-mono text-[0.7rem] text-muted-foreground">
                              {formatTrackSlot(track)}
                            </span>
                            <span className={cn("min-w-0 flex-1 truncate", track.completed && "text-muted-foreground line-through")}>
                              {track.title}
                            </span>
                            {track.durationMs != null && track.durationMs > 0 && (
                              <span className="shrink-0 font-mono text-[0.7rem] text-muted-foreground">
                                {formatDuration(track.durationMs)}
                              </span>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                );
              })}
              {!hasAnyPreviews && (
                <p className="text-[0.7rem] text-muted-foreground">
                  30s previews &amp; audio vectors load automatically in the background.
                </p>
              )}
            </div>
          )}
        </div>
      )}

      <div className="mt-auto">
        <div className="relative h-4 font-mono text-[0.65rem] text-primary" aria-hidden>
          <span className="absolute left-[90%] -translate-x-1/2">{publishThreshold * 100}%</span>
        </div>
        <div
          className="relative flex h-2 gap-px sm:gap-0.5"
          role="progressbar"
          aria-label={`${album.title} listening progress`}
          aria-valuenow={percentage}
        >
          {segments.map((fraction, index) => (
            <span key={index} className="min-w-0 flex-1 overflow-hidden rounded-sm bg-muted" aria-hidden>
              <span className="block h-full rounded-sm bg-foreground" style={{ width: `${fraction * 100}%` }} />
            </span>
          ))}
          <span aria-hidden className="absolute -inset-y-0.5 left-[90%] w-0.5 bg-primary" />
        </div>
        <p className="mt-2 flex justify-between gap-2 text-xs text-muted-foreground">
          <span className="font-mono tabular-nums text-foreground">{percentage}% listened</span>
          <span>{album.totalTracks > 0 ? `${album.tracksPlayed} of ${album.totalTracks} tracks` : "Track count unknown"}</span>
        </p>
      </div>
      <div className="grid grid-cols-2 gap-2">
        <Button type="button" variant="outline" className="h-11 w-full" asChild>
          <Link href={`/admin/albums/${album.id}`}>Edit / review</Link>
        </Button>
        <Button
          type="button"
          variant={ready ? "default" : "outline"}
          className="h-11 w-full"
          disabled={disabled}
          onClick={publish}
          aria-label={`Publish now: ${album.title}`}
        >
          <Send aria-hidden />Publish now
        </Button>
      </div>
    </article>
  );
}

function ArtworkDiff({ artist, disabled, choose }: {
  artist: PendingArtist;
  disabled: boolean;
  choose: (action: "approve" | "reject") => void;
}) {
  return (
    <article className={cn(panel, "grid gap-3.5 p-3.5")}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h3 className="min-w-0 font-semibold break-words">{artist.name}</h3>
        {artist.pendingImageDetectedAt && (
          <time dateTime={artist.pendingImageDetectedAt.toISOString()} className="font-mono text-xs text-muted-foreground">
            {dateFormat.format(artist.pendingImageDetectedAt)}
          </time>
        )}
      </div>
      <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2.5">
        <div>
          <p className="mb-1.5 text-xs font-medium text-muted-foreground">Current</p>
          <AdminArtwork portrait url={mediaUrl(artist.imagePath) ?? artist.imageUrl} alt={`Current portrait of ${artist.name}`} />
        </div>
        <ArrowRight size={15} aria-hidden className="mt-5 text-muted-foreground" />
        <div>
          <p className="mb-1.5 text-xs font-medium text-primary">New</p>
          <AdminArtwork portrait url={artist.pendingImageUrl} alt={`New portrait of ${artist.name}`} className="ring-1 ring-primary" />
        </div>
      </div>
      {artist.imageLocked && (
        <p className="flex items-center gap-1.5 text-xs text-[var(--admin-amber)]">
          <LockKeyhole size={12} aria-hidden />Current artwork is locked
        </p>
      )}
      <div className="grid grid-cols-2 gap-2">
        <Button type="button" variant="outline" className="h-11 px-2" disabled={disabled}
          aria-label={`Keep current artwork for ${artist.name}`} onClick={() => choose("reject")}>
          Keep current
        </Button>
        <Button type="button" className="h-11 px-2" disabled={disabled || artist.imageLocked}
          aria-label={`Approve artwork for ${artist.name}`} onClick={() => choose("approve")}>
          <Check aria-hidden />Approve
        </Button>
      </div>
    </article>
  );
}

export function DashboardClient({
  data,
  spotifyConfigured,
  discogsConfigured = false,
  vinylVisionConfigured = false,
}: {
  data: AdminDashboardData;
  spotifyConfigured: boolean;
  discogsConfigured?: boolean;
  vinylVisionConfigured?: boolean;
}) {
  const [oldestFirst, setOldestFirst] = useState(false);
  const [vinylDialogOpen, setVinylDialogOpen] = useState(false);
  const [playingPreviewId, setPlayingPreviewId] = useState<string | null>(null);
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);
  const { inProgress, pendingArtistArtwork, audioJobs, jobsSummary } = data;
  const pendingReview = oldestFirst ? [...data.pendingReview].sort((a, b) => {
    const aTime = a.lastListenedAt?.getTime() ?? Infinity;
    const bTime = b.lastListenedAt?.getTime() ?? Infinity;
    return aTime === bTime ? 0 : aTime - bTime;
  }) : data.pendingReview;
  const audioQueueTotal = jobsSummary.audioRunning + jobsSummary.audioPending + jobsSummary.audioFailed;
  const nextAlbum = pendingReview[0];
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [refreshing, startRefresh] = useTransition();
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    return () => {
      previewAudioRef.current?.pause();
      previewAudioRef.current = null;
    };
  }, []);

  function togglePreview(trackId: string, previewUrl: string) {
    if (playingPreviewId === trackId) {
      previewAudioRef.current?.pause();
      setPlayingPreviewId(null);
      return;
    }
    if (!previewAudioRef.current) {
      const audio = new Audio();
      audio.addEventListener("ended", () => setPlayingPreviewId(null));
      audio.addEventListener("error", () => setPlayingPreviewId(null));
      previewAudioRef.current = audio;
    }
    const audio = previewAudioRef.current;
    audio.pause();
    audio.src = previewUrl;
    audio.currentTime = 0;
    setPlayingPreviewId(trackId);
    void audio.play().catch(() => setPlayingPreviewId(null));
  }

  const nowPlaying = data.nowPlaying;
  useEffect(() => {
    const computeDelayMs = () => {
      if (!nowPlaying?.isPlaying) return 15_000;
      if (nowPlaying.durationMs != null && nowPlaying.positionMs != null) {
        const polledAt = nowPlaying.lastPolledAt ? Date.parse(nowPlaying.lastPolledAt) : Date.now();
        const elapsed = Number.isFinite(polledAt) ? Math.max(0, Date.now() - polledAt) : 0;
        const remaining = Math.max(0, nowPlaying.durationMs - (nowPlaying.positionMs + elapsed));
        return Math.min(10_000, Math.max(3_000, remaining + 1_500));
      }
      return 10_000;
    };
    let timer = 0;
    const schedule = () => {
      timer = window.setTimeout(() => {
        if (!busy && document.visibilityState === "visible") router.refresh();
        schedule();
      }, computeDelayMs());
    };
    schedule();
    const onVisibility = () => {
      if (!busy && document.visibilityState === "visible") router.refresh();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [busy, data, nowPlaying, router]);

  async function decide(path: string, successMessage: string, body?: object) {
    if (busy || refreshing) return;
    setBusy(true);
    setError("");
    setStatus("");

    try {
      const response = await fetch(path, {
        method: "POST",
        ...(body && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
      });
      if (response.status === 401) {
        window.location.assign(adminLoginPath("/admin"));
        return;
      }
      if (response.ok) {
        setStatus(successMessage);
      } else {
        const payload = await response.json().catch(() => null);
        setError(payload?.error ?? "The change couldn’t be saved. Try again.");
      }
      if (response.ok || response.status === 409) startRefresh(() => router.refresh());
    } catch {
      setError("Couldn’t reach albumlog. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="grid gap-6">
      <header className="flex flex-wrap items-end justify-between gap-3.5">
        <div>
          <h1 className="admin-display text-5xl leading-none md:text-[3.5rem]">Dashboard</h1>
          <p className="mt-1.5 text-muted-foreground">
            {pendingReview.length === 0 ? "Review inbox is clear"
              : `${pendingReview.length} ${pendingReview.length === 1 ? "album" : "albums"} waiting for review`}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            className="h-11"
            onClick={() => setVinylDialogOpen(true)}
          >
            <Disc3 aria-hidden />Track a vinyl
          </Button>
          {spotifyConfigured && (
            <Button asChild variant="outline" className="h-11">
              <a href="/api/admin/spotify/authorize">Connect Spotify</a>
            </Button>
          )}
          {nextAlbum && (
            <Button className="h-11" asChild>
              <Link href={`/admin/albums/${nextAlbum.id}`}>Review next album<ArrowRight aria-hidden /></Link>
            </Button>
          )}
        </div>
      </header>

      <TrackVinylDialog
        open={vinylDialogOpen}
        onOpenChange={setVinylDialogOpen}
        discogsConfigured={discogsConfigured}
        vinylVisionConfigured={vinylVisionConfigured}
        onTracked={(message) => {
          setError("");
          setStatus(message);
          startRefresh(() => router.refresh());
        }}
      />

      <WorkerStrip
        summary={jobsSummary}
        jobsByType={data.jobsByType}
        backfills={data.backfills}
        artworkCount={pendingArtistArtwork.length}
      />
      <CoverageStrip
        coverage={data.coverage}
        jobsByType={data.jobsByType}
        backfills={data.backfills}
        disabled={busy || refreshing}
        onEnrichMissing={() => decide("/api/admin/jobs/enrich-missing", "Queued missing albums for enrichment (updates metadata_vec as it runs).")}
      />
      <div role="status" className={cn("text-sm text-[var(--admin-green)]", !status && "sr-only")}>{status}</div>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}

      <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,1fr)_minmax(18rem,0.53fr)]">
        <div className="grid gap-7">
          {jobsSummary.live && data.nowPlaying && (
            <CurrentlyPlayingCard
              nowPlaying={data.nowPlaying}
              disabled={busy || refreshing}
              onStartTracking={() => decide(
                "/api/admin/spotify/track-override",
                `Started tracking ${data.nowPlaying?.albumTitle ?? "current release"}.`,
                { action: "start_tracking" },
              )}
              onPublish={() => decide(
                "/api/admin/spotify/track-override",
                `Moved ${data.nowPlaying?.albumTitle ?? "current release"} to Pending review.`,
                { action: "publish" },
              )}
            />
          )}

          <DashboardSection title="In progress" count={inProgress.length}>
            {inProgress.length ? (
              <div className="grid gap-3 sm:grid-cols-2">
                {inProgress.map((album) => (
                  <ListeningCard
                    key={album.id}
                    album={album}
                    playback={jobsSummary.live ? jobsSummary.playback : null}
                    disabled={busy || refreshing}
                    playingPreviewId={playingPreviewId}
                    onTogglePreview={togglePreview}
                    onToggleTracks={(trackIds, completed) => decide(
                      `/api/admin/albums/${album.id}/progress`,
                      completed ? `Updated progress for ${album.title}.` : `Cleared track progress for ${album.title}.`,
                      { trackIds, completed },
                    )}
                    publish={() => decide(`/api/admin/albums/${album.id}/publish`, `${album.title} moved to Pending review.`)}
                  />
                ))}
              </div>
            ) : <EmptyQueue>No listens are being tracked.</EmptyQueue>}
          </DashboardSection>

          <DashboardSection title="Pending review" count={pendingReview.length} actions={
            <div className="admin-segment ml-auto inline-flex" role="group" aria-label="Pending review sort">
              <Button type="button" variant="ghost" size="sm" aria-pressed={!oldestFirst}
                onClick={() => setOldestFirst(false)}>Most recent</Button>
              <Button type="button" variant="ghost" size="sm" aria-pressed={oldestFirst}
                onClick={() => setOldestFirst(true)}>Oldest first</Button>
            </div>
          }>
            {nextAlbum ? (
              <ul className={cn(panel, "divide-y divide-border overflow-hidden")}>
                {pendingReview.map((album) => <PendingReviewRow key={album.id} album={album} />)}
              </ul>
            ) : <EmptyQueue>No albums are waiting for review.</EmptyQueue>}
          </DashboardSection>
        </div>

        <div className="grid gap-7">
          <DashboardSection title="Audio embedding queue" count={audioQueueTotal}>
            {audioJobs.length ? (
              <div className={cn(panel, "overflow-hidden")}>
                {jobsSummary.audioFailed > 0 && (
                  <div className="flex items-center justify-between gap-2 border-b border-border px-3.5 py-2.5 text-xs">
                    <span className="text-destructive">{jobsSummary.audioFailed} failed (stayed in queue)</span>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={busy || refreshing}
                      onClick={() => decide("/api/admin/jobs/retry", "Queued failed audio jobs for retry.")}
                    >
                      <RotateCcw size={13} aria-hidden />Retry all failed
                    </Button>
                  </div>
                )}
                <ul className="max-h-96 divide-y divide-border overflow-y-auto">
                  {audioJobs.map((job) => (
                    <li key={job.id} className="flex items-start justify-between gap-2.5 px-3.5 py-2.5 text-xs">
                      <div className="min-w-0">
                        {job.albumId ? (
                          <Link href={`/admin/albums/${job.albumId}`} className="font-medium break-words hover:underline">
                            {job.albumTitle ?? "Unknown album"}
                          </Link>
                        ) : (
                          <span className="font-medium">{job.albumTitle ?? "Unknown album"}</span>
                        )}
                        <div className="mt-1 flex flex-wrap items-center gap-1.5">
                          <span className={cn(
                            chip,
                            job.status === "failed" && "bg-destructive/15 text-destructive",
                            job.status === "running" && readyChip,
                          )}>
                            {job.status === "failed" ? `Failed (${job.attempts}/3)`
                              : job.status === "running" ? "Embedding…"
                              : job.attempts > 0 ? `Retrying (${job.attempts}/3)` : "Queued"}
                          </span>
                          <time dateTime={job.updatedAt.toISOString()} className="font-mono text-muted-foreground">
                            {timeFormat.format(job.updatedAt)} UTC
                          </time>
                        </div>
                        {job.lastError && (
                          <p className="mt-1 break-words text-muted-foreground">{job.lastError}</p>
                        )}
                      </div>
                      {job.status === "failed" && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="shrink-0"
                          disabled={busy || refreshing}
                          aria-label={`Retry embedding for ${job.albumTitle ?? "album"}`}
                          onClick={() => decide("/api/admin/jobs/retry", `Re-queued ${job.albumTitle ?? "album"} for embedding.`, { jobId: job.id })}
                        >
                          <RotateCcw size={12} aria-hidden />Retry
                        </Button>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            ) : <EmptyQueue>No audio embedding jobs queued or failed.</EmptyQueue>}
          </DashboardSection>

          <DashboardSection title="Artist artwork" count={pendingArtistArtwork.length}>
            {pendingArtistArtwork.length ? (
              <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-1">
                {pendingArtistArtwork.map((artist) => (
                  <ArtworkDiff
                    key={artist.id}
                    artist={artist}
                    disabled={busy || refreshing}
                    choose={(action) => decide(
                      `/api/admin/artists/${artist.id}/artwork`,
                      action === "approve" ? `Approved new artwork for ${artist.name}.` : `Kept current artwork for ${artist.name}.`,
                      { action, pendingImageUrl: artist.pendingImageUrl },
                    )}
                  />
                ))}
              </div>
            ) : <EmptyQueue>No artwork changes to review.</EmptyQueue>}
          </DashboardSection>
        </div>
      </div>
    </div>
  );
}
