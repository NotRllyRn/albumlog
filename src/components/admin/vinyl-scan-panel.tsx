"use client";

import { ArrowLeft, Check, Disc3, Loader2, RefreshCw, Search, X } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

import { AdminArtwork } from "@/components/admin/admin-artwork";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { adminLoginPath } from "@/lib/admin-path";
import type { DiscogsReleaseDetail } from "@/lib/enrichment/discogs";
import { mediaUrl } from "@/lib/media-path";
import { cn } from "@/lib/utils";
import type { ExistingCatalogMatch } from "@/lib/vinyl";
import type { VinylScanCandidate, VinylScanState } from "@/lib/vinyl-scan-types";
import { formatTrackSlot, groupTracksForDisplay } from "@/lib/vinyl-sides";

const statusLabels: Record<ExistingCatalogMatch["status"], string> = {
  listen_to: "Listen to",
  in_progress: "In progress",
  pending_review: "Pending review",
  reviewed: "Reviewed",
};

function formatDuration(ms: number | null) {
  if (ms == null || !Number.isFinite(ms) || ms <= 0) return "";
  const totalSeconds = Math.floor(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

export function VinylScanPanel({
  albumId,
  scan,
  onApplied,
}: {
  albumId: string;
  scan: VinylScanState;
  onApplied?: (message: string) => void;
}) {
  const router = useRouter();
  const [manualCandidates, setManualCandidates] = useState<VinylScanCandidate[] | null>(null);
  const [manualSearchQuery, setManualSearchQuery] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);
  const [loadingReleaseId, setLoadingReleaseId] = useState<string | null>(null);
  const [selectedRelease, setSelectedRelease] = useState<DiscogsReleaseDetail | null>(null);
  const [existingMatch, setExistingMatch] = useState<ExistingCatalogMatch | null>(null);
  const [linkMode, setLinkMode] = useState<"existing" | "new">("existing");
  const [submitting, setSubmitting] = useState(false);
  const [zoomPhoto, setZoomPhoto] = useState<string | null>(null);
  const [error, setError] = useState("");

  const candidates = manualCandidates ?? scan.candidates;
  const defaultQuery = [scan.extracted?.artist, scan.extracted?.title, scan.extracted?.catno].filter(Boolean).join(" ");
  const searchQuery = manualSearchQuery ?? defaultQuery;

  // Poll cleanly while identification is running in the background.
  useEffect(() => {
    if (scan.status !== "identifying") return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") router.refresh();
    }, 2_000);
    return () => window.clearInterval(timer);
  }, [scan.status, router]);

  async function handleSearch(event: React.FormEvent) {
    event.preventDefault();
    if (!searchQuery.trim() || searching) return;
    setSearching(true);
    setError("");
    setSelectedRelease(null);
    try {
      const res = await fetch("/api/admin/vinyl/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: searchQuery.trim(), vinylOnly: true }),
      });
      if (res.status === 401) {
        window.location.assign(adminLoginPath(`/admin/albums/${albumId}`));
        return;
      }
      const payload = await res.json().catch(() => null);
      if (!res.ok) {
        setError(payload?.error ?? "Discogs search failed.");
        return;
      }
      setManualCandidates(Array.isArray(payload?.candidates) ? payload.candidates : []);
    } catch {
      setError("Couldn’t reach albumlog. Try again.");
    } finally {
      setSearching(false);
    }
  }

  async function inspectRelease(discogsId: string) {
    setLoadingReleaseId(discogsId);
    setError("");
    try {
      const res = await fetch("/api/admin/vinyl/release", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ discogsId }),
      });
      if (res.status === 401) {
        window.location.assign(adminLoginPath(`/admin/albums/${albumId}`));
        return;
      }
      const payload = await res.json().catch(() => null);
      if (!res.ok || !payload?.release) {
        setError(payload?.error ?? "Couldn’t load Discogs release details.");
        return;
      }
      setSelectedRelease(payload.release);
      // Ignore matching ourselves if somehow already matched.
      const match = payload.existingMatch?.id === albumId ? null : (payload.existingMatch ?? null);
      setExistingMatch(match);
      setLinkMode(match ? "existing" : "new");
    } catch {
      setError("Couldn’t reach albumlog. Try again.");
    } finally {
      setLoadingReleaseId(null);
    }
  }

  async function applyPressing(startMode: "in_progress" | "pending_review") {
    if (!selectedRelease || submitting) return;
    setSubmitting(true);
    setError("");
    try {
      const useExisting = Boolean(existingMatch && linkMode === "existing");
      const res = await fetch(`/api/admin/albums/${albumId}/vinyl-scan`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "apply",
          discogsId: selectedRelease.discogsId,
          existingAlbumId: useExisting ? existingMatch!.id : null,
          startMode,
        }),
      });
      if (res.status === 401) {
        window.location.assign(adminLoginPath(`/admin/albums/${albumId}`));
        return;
      }
      const payload = await res.json().catch(() => null);
      if (!res.ok) {
        setError(payload?.error ?? "Couldn’t apply pressing.");
        return;
      }
      if (payload?.mergedIntoExisting && payload?.album?.id) {
        router.replace(`/admin/albums/${payload.album.id}`);
        return;
      }
      setSelectedRelease(null);
      onApplied?.(`Applied ${payload?.album?.title ?? selectedRelease.title}. Previews & embeddings queued.`);
      setManualCandidates(null);
      setManualSearchQuery(null);
      router.refresh();
    } catch {
      setError("Couldn’t reach albumlog. Try again.");
    } finally {
      setSubmitting(false);
    }
  }

  async function retryScan() {
    if (submitting) return;
    setSubmitting(true);
    setError("");
    try {
      const res = await fetch(`/api/admin/albums/${albumId}/vinyl-scan`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "retry" }),
      });
      if (!res.ok) {
        const payload = await res.json().catch(() => null);
        setError(payload?.error ?? "Couldn’t retry scan.");
        return;
      }
      setManualCandidates(null);
      setManualSearchQuery(null);
      router.refresh();
    } catch {
      setError("Couldn’t reach albumlog. Try again.");
    } finally {
      setSubmitting(false);
    }
  }

  async function dismissScan() {
    if (submitting) return;
    setSubmitting(true);
    setError("");
    try {
      const res = await fetch(`/api/admin/albums/${albumId}/vinyl-scan`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "dismiss" }),
      });
      if (!res.ok) {
        const payload = await res.json().catch(() => null);
        setError(payload?.error ?? "Couldn’t dismiss scan.");
        return;
      }
      setManualCandidates(null);
      setManualSearchQuery(null);
      router.refresh();
    } catch {
      setError("Couldn’t reach albumlog. Try again.");
    } finally {
      setSubmitting(false);
    }
  }

  const useExistingMatch = Boolean(existingMatch && linkMode === "existing");
  const existingAlreadyPublished = Boolean(
    useExistingMatch && (existingMatch?.status === "reviewed" || existingMatch?.status === "pending_review"),
  );
  const trackGroups = selectedRelease ? groupTracksForDisplay(selectedRelease.tracks) : [];

  return (
    <section
      aria-label="Vinyl sleeve scan"
      className="mb-6 rounded-lg border-2 border-primary/40 bg-card p-4 shadow-xs"
    >
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
        <div className="flex items-center gap-2">
          <Disc3 className="size-5 text-primary" aria-hidden />
          <h2 className="text-base font-semibold">Vinyl sleeve scan</h2>
          <span className={cn(
            "rounded px-1.5 py-0.5 text-xs font-medium",
            scan.status === "identifying"
              ? "bg-muted text-muted-foreground"
              : scan.status === "error"
                ? "bg-destructive/15 text-destructive"
                : "bg-[var(--admin-green-bg)] text-[var(--admin-green)]",
          )}>
            {scan.status === "identifying" ? "Identifying…" : scan.status === "error" ? "Scan failed" : "Pick pressing"}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {scan.status !== "identifying" && scan.photoPaths.length > 0 && (
            <Button type="button" variant="outline" size="sm" disabled={submitting} onClick={retryScan}>
              <RefreshCw className="size-3.5" aria-hidden />Re-scan
            </Button>
          )}
          <Button type="button" variant="ghost" size="sm" disabled={submitting} onClick={dismissScan}>
            Dismiss
          </Button>
        </div>
      </header>

      {scan.photoPaths.length > 0 && (
        <div className="mt-3">
          <p className="mb-1.5 text-xs font-medium text-muted-foreground">
            Saved sleeve photos ({scan.photoPaths.length}) — tap to zoom
          </p>
          <div className="flex flex-wrap gap-2">
            {scan.photoPaths.map((path, index) => {
              const url = mediaUrl(path);
              if (!url) return null;
              return (
                <button
                  key={path}
                  type="button"
                  onClick={() => setZoomPhoto(url)}
                  className="size-20 overflow-hidden rounded-md border border-border bg-muted transition-opacity hover:opacity-90 sm:size-24"
                >
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={url} alt={`Scanned vinyl sleeve ${index + 1}`} className="size-full object-cover" />
                </button>
              );
            })}
          </div>
        </div>
      )}

      {zoomPhoto && (
        <div
          role="dialog"
          aria-label="Sleeve photo preview"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4"
          onClick={() => setZoomPhoto(null)}
        >
          <div className="relative max-h-[90vh] max-w-3xl" onClick={(e) => e.stopPropagation()}>
            <Button
              type="button"
              variant="secondary"
              size="icon"
              aria-label="Close photo preview"
              onClick={() => setZoomPhoto(null)}
              className="absolute top-2 right-2 z-10"
            >
              <X className="size-4" aria-hidden />
            </Button>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={zoomPhoto} alt="Zoomed sleeve photo" className="max-h-[85vh] rounded-lg object-contain" />
          </div>
        </div>
      )}

      {(error || scan.error) && (
        <p role="alert" className="mt-3 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error || scan.error}
        </p>
      )}

      {scan.status === "identifying" ? (
        <div className="mt-4 flex items-center gap-3 rounded-md border border-border bg-muted/30 px-3.5 py-4 text-sm text-muted-foreground">
          <Loader2 className="size-5 shrink-0 animate-spin text-primary" aria-hidden />
          <div>
            <p className="font-medium text-foreground">Reading sleeve &amp; matching Discogs pressings…</p>
            <p className="text-xs">Safe to close this tab — your photos are saved and results will wait here when you come back.</p>
          </div>
        </div>
      ) : selectedRelease ? (
        <div className="mt-4 grid gap-3.5">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="w-fit px-2"
            disabled={submitting}
            onClick={() => {
              setSelectedRelease(null);
              setExistingMatch(null);
            }}
          >
            <ArrowLeft className="size-4" aria-hidden />Back to pressings
          </Button>

          <div className="flex items-start gap-3.5 rounded-lg border border-border bg-muted/20 p-3">
            <AdminArtwork url={selectedRelease.coverUrl} className="w-20 shrink-0" />
            <div className="min-w-0 flex-1">
              <h3 className="text-base font-semibold break-words">{selectedRelease.title}</h3>
              {selectedRelease.artists.length > 0 && (
                <p className="text-sm text-muted-foreground">{selectedRelease.artists.join(", ")}</p>
              )}
              <div className="mt-2 flex flex-wrap gap-1.5 text-xs text-muted-foreground">
                {selectedRelease.releaseYear && (
                  <span className="rounded bg-muted px-1.5 py-0.5 font-mono">
                    {selectedRelease.releaseYear}
                    {selectedRelease.originalReleaseYear && selectedRelease.originalReleaseYear !== selectedRelease.releaseYear
                      ? ` (orig. ${selectedRelease.originalReleaseYear})`
                      : ""}
                  </span>
                )}
                {selectedRelease.country && <span className="rounded bg-muted px-1.5 py-0.5">{selectedRelease.country}</span>}
                {selectedRelease.recordLabel && <span className="rounded bg-muted px-1.5 py-0.5">{selectedRelease.recordLabel}</span>}
                {selectedRelease.catno && <span className="rounded bg-muted px-1.5 py-0.5 font-mono">{selectedRelease.catno}</span>}
                {selectedRelease.formatSummary && <span className="rounded bg-muted px-1.5 py-0.5">{selectedRelease.formatSummary}</span>}
              </div>
            </div>
          </div>

          {existingMatch && (
            <div className="rounded-lg border border-border bg-muted/40 p-3 text-sm">
              <div className="flex items-center gap-2.5">
                <AdminArtwork
                  url={mediaUrl(existingMatch.coverPath) ?? existingMatch.coverUrl}
                  className="w-10 shrink-0"
                />
                <div className="min-w-0 flex-1">
                  <p className="font-medium">Already in your catalog</p>
                  <p className="truncate text-xs text-muted-foreground">
                    {existingMatch.title}{existingMatch.artistName ? ` — ${existingMatch.artistName}` : ""} · {statusLabels[existingMatch.status]}
                  </p>
                </div>
              </div>
              <div className="mt-2.5 grid gap-2 sm:grid-cols-2">
                <button
                  type="button"
                  onClick={() => setLinkMode("existing")}
                  className={cn(
                    "rounded-md border px-3 py-2 text-left text-xs transition-colors",
                    linkMode === "existing"
                      ? "border-primary bg-background font-medium"
                      : "border-border bg-transparent text-muted-foreground hover:bg-background/60",
                  )}
                >
                  <div className="flex items-center gap-1.5">
                    {linkMode === "existing" && <Check className="size-3.5 text-primary" aria-hidden />}
                    <span>Spin existing album</span>
                  </div>
                  <p className="mt-0.5 text-[0.7rem] text-muted-foreground">
                    Link pressing to existing album &amp; remove this draft
                  </p>
                </button>
                <button
                  type="button"
                  onClick={() => setLinkMode("new")}
                  className={cn(
                    "rounded-md border px-3 py-2 text-left text-xs transition-colors",
                    linkMode === "new"
                      ? "border-primary bg-background font-medium"
                      : "border-border bg-transparent text-muted-foreground hover:bg-background/60",
                  )}
                >
                  <div className="flex items-center gap-1.5">
                    {linkMode === "new" && <Check className="size-3.5 text-primary" aria-hidden />}
                    <span>Fill this album</span>
                  </div>
                  <p className="mt-0.5 text-[0.7rem] text-muted-foreground">
                    Keep as a separate catalog entry for this LP
                  </p>
                </button>
              </div>
            </div>
          )}

          <div className="rounded-lg border border-border bg-background p-3">
            <div className="mb-2 flex items-baseline justify-between">
              <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                Tracklist ({selectedRelease.tracks.length})
              </h4>
              <span className="font-mono text-xs text-muted-foreground">Discogs #{selectedRelease.discogsId}</span>
            </div>
            {trackGroups.length ? (
              <div className="max-h-56 space-y-2.5 overflow-y-auto pr-1">
                {trackGroups.map((group) => (
                  <div key={group.key}>
                    {group.label && (
                      <p className="mb-1 font-mono text-[0.7rem] font-semibold uppercase tracking-wider text-primary">
                        {group.label}
                      </p>
                    )}
                    <ol className="space-y-1">
                      {group.tracks.map((track) => (
                        <li key={`${track.discNumber}-${track.trackNumber}`} className="flex items-baseline gap-2.5 text-xs">
                          <span className="w-7 shrink-0 text-right font-mono text-muted-foreground">
                            {formatTrackSlot(track)}
                          </span>
                          <span className="min-w-0 flex-1 truncate">{track.title}</span>
                          {track.durationMs && (
                            <span className="shrink-0 font-mono text-muted-foreground">{formatDuration(track.durationMs)}</span>
                          )}
                        </li>
                      ))}
                    </ol>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">No tracklist listed on this Discogs release.</p>
            )}
          </div>

          <div className="flex flex-wrap justify-end gap-2">
            {existingAlreadyPublished ? (
              <Button type="button" disabled={submitting} onClick={() => applyPressing("pending_review")}>
                {submitting && <Loader2 className="size-4 animate-spin" aria-hidden />}
                Log vinyl spin on existing album
              </Button>
            ) : (
              <>
                <Button type="button" variant="outline" disabled={submitting} onClick={() => applyPressing("pending_review")}>
                  Apply &amp; log review now
                </Button>
                <Button type="button" disabled={submitting} onClick={() => applyPressing("in_progress")}>
                  {submitting && <Loader2 className="size-4 animate-spin" aria-hidden />}
                  Apply &amp; track on vinyl
                </Button>
              </>
            )}
          </div>
        </div>
      ) : (
        <div className="mt-4 grid gap-3">
          {scan.extracted && (
            <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
              <span className="font-medium text-foreground">Detected:</span>
              {scan.extracted.artist && <span className="rounded bg-muted px-1.5 py-0.5">{scan.extracted.artist}</span>}
              {scan.extracted.title && <span className="rounded bg-muted px-1.5 py-0.5">{scan.extracted.title}</span>}
              {scan.extracted.catno && <span className="rounded bg-muted px-1.5 py-0.5 font-mono">{scan.extracted.catno}</span>}
              {scan.extracted.barcode && <span className="rounded bg-muted px-1.5 py-0.5 font-mono">{scan.extracted.barcode}</span>}
              {scan.extracted.label && <span className="rounded bg-muted px-1.5 py-0.5">{scan.extracted.label}</span>}
              {scan.extracted.year && <span className="rounded bg-muted px-1.5 py-0.5 font-mono">{scan.extracted.year}</span>}
            </div>
          )}

          <form onSubmit={handleSearch} className="flex gap-2">
            <Input
              value={searchQuery}
              onChange={(e) => setManualSearchQuery(e.target.value)}
              placeholder="Refine Discogs search (artist, title, cat#, barcode, or URL)…"
              aria-label="Refine Discogs pressing search"
              className="h-10"
              disabled={searching}
            />
            <Button type="submit" variant="outline" className="h-10 shrink-0" disabled={searching}>
              {searching ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <Search className="size-4" aria-hidden />}
              Search
            </Button>
          </form>

          {candidates.length > 0 ? (
            <ul className="max-h-80 divide-y divide-border overflow-y-auto rounded-lg border border-border bg-background">
              {candidates.map((item) => {
                const loadingThis = loadingReleaseId === item.discogsId;
                return (
                  <li key={item.discogsId}>
                    <button
                      type="button"
                      disabled={loadingReleaseId !== null}
                      onClick={() => inspectRelease(item.discogsId)}
                      className="flex w-full items-center gap-3 px-3 py-2.5 text-left transition-colors hover:bg-muted disabled:opacity-60"
                    >
                      <AdminArtwork url={item.thumbUrl ?? item.coverUrl} className="w-12 shrink-0" />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-sm font-medium">{item.title}</div>
                        {item.artist && <div className="truncate text-xs text-muted-foreground">{item.artist}</div>}
                        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[0.7rem] text-muted-foreground">
                          {item.year && <span className="rounded bg-muted px-1.5 py-0.5 font-mono">{item.year}</span>}
                          {item.country && <span className="rounded bg-muted px-1.5 py-0.5">{item.country}</span>}
                          {item.label && <span className="rounded bg-muted px-1.5 py-0.5">{item.label}</span>}
                          {item.catno && <span className="rounded bg-muted px-1.5 py-0.5 font-mono">{item.catno}</span>}
                          {item.format.filter((f) => f.toLowerCase() !== "vinyl").slice(0, 3).map((tag) => (
                            <span key={tag} className="rounded border border-border px-1.5 py-0.5">{tag}</span>
                          ))}
                          {item.existingMatch && item.existingMatch.id !== albumId && (
                            <span className="rounded bg-[var(--admin-amber-bg)] px-1.5 py-0.5 font-medium text-[var(--admin-amber)]">
                              In catalog · {statusLabels[item.existingMatch.status]}
                            </span>
                          )}
                        </div>
                      </div>
                      {loadingThis && <Loader2 className="size-4 shrink-0 animate-spin text-muted-foreground" aria-hidden />}
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="rounded-md border border-border bg-muted/20 px-3 py-4 text-center text-xs text-muted-foreground">
              No pressings matched yet — refine the search above or paste a Discogs release URL.
            </p>
          )}
        </div>
      )}
    </section>
  );
}
