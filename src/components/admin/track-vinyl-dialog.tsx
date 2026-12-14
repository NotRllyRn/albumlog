"use client";

import {
  ArrowLeft, Camera, Check, Disc3, Loader2, Search, Sparkles, Upload, X,
} from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import { AdminArtwork } from "@/components/admin/admin-artwork";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { adminLoginPath } from "@/lib/admin-path";
import type { DiscogsReleaseDetail, DiscogsSearchCandidate } from "@/lib/enrichment/discogs";
import type { VinylVisionExtraction } from "@/lib/enrichment/vinyl-vision";
import { mediaUrl } from "@/lib/media-path";
import { cn } from "@/lib/utils";
import type { ExistingCatalogMatch } from "@/lib/vinyl";
import { formatTrackSlot, groupTracksForDisplay } from "@/lib/vinyl-sides";

type CandidateWithMatch = DiscogsSearchCandidate & {
  existingMatch: ExistingCatalogMatch | null;
};

type SelectedPhoto = {
  id: string;
  file: File;
  previewUrl: string;
};

function formatDuration(ms: number | null) {
  if (ms == null || !Number.isFinite(ms) || ms <= 0) return "";
  const totalSeconds = Math.floor(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

const statusLabels: Record<ExistingCatalogMatch["status"], string> = {
  listen_to: "Listen to",
  in_progress: "In progress",
  pending_review: "Pending review",
  reviewed: "Reviewed",
};

export function TrackVinylDialog({
  open,
  onOpenChange,
  discogsConfigured,
  vinylVisionConfigured,
  onTracked,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  discogsConfigured: boolean;
  vinylVisionConfigured: boolean;
  onTracked: (message: string) => void;
}) {
  const router = useRouter();
  const [tab, setTab] = useState<"search" | "scan">("search");
  const [query, setQuery] = useState("");
  const [showFilters, setShowFilters] = useState(false);
  const [artist, setArtist] = useState("");
  const [title, setTitle] = useState("");
  const [catno, setCatno] = useState("");
  const [barcode, setBarcode] = useState("");
  const [vinylOnly, setVinylOnly] = useState(true);

  const [searching, setSearching] = useState(false);
  const [candidates, setCandidates] = useState<CandidateWithMatch[]>([]);
  const [searchedOnce, setSearchedOnce] = useState(false);

  const [photos, setPhotos] = useState<SelectedPhoto[]>([]);
  const [identifying, setIdentifying] = useState(false);
  const [extracted, setExtracted] = useState<VinylVisionExtraction | null>(null);

  const [loadingReleaseId, setLoadingReleaseId] = useState<string | null>(null);
  const [selectedRelease, setSelectedRelease] = useState<DiscogsReleaseDetail | null>(null);
  const [existingMatch, setExistingMatch] = useState<ExistingCatalogMatch | null>(null);
  const [linkMode, setLinkMode] = useState<"existing" | "new">("existing");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  const fileInputRef = useRef<HTMLInputElement>(null);
  const cameraInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    return () => {
      for (const photo of photos) URL.revokeObjectURL(photo.previewUrl);
    };
  }, [photos]);

  function resetSelection() {
    setSelectedRelease(null);
    setExistingMatch(null);
    setLinkMode("existing");
    setError("");
  }

  function addPhotos(fileList: FileList | null) {
    if (!fileList?.length) return;
    setError("");
    const incoming = Array.from(fileList).filter((file) => file.type.startsWith("image/"));
    if (!incoming.length) {
      setError("Choose JPEG, PNG, WebP, or HEIC sleeve photos.");
      return;
    }
    setPhotos((prev) => {
      const remaining = Math.max(0, 4 - prev.length);
      const added = incoming.slice(0, remaining).map((file) => ({
        id: `${file.name}-${file.size}-${crypto.randomUUID()}`,
        file,
        previewUrl: URL.createObjectURL(file),
      }));
      return [...prev, ...added];
    });
  }

  function removePhoto(id: string) {
    setPhotos((prev) => {
      const target = prev.find((p) => p.id === id);
      if (target) URL.revokeObjectURL(target.previewUrl);
      return prev.filter((p) => p.id !== id);
    });
  }

  async function handleSearch(event?: React.FormEvent) {
    event?.preventDefault();
    if (!query.trim() && !artist.trim() && !title.trim() && !catno.trim() && !barcode.trim()) {
      setError("Enter an album, artist, catalog number, barcode, or Discogs URL.");
      return;
    }
    setSearching(true);
    setError("");
    setSelectedRelease(null);
    try {
      const response = await fetch("/api/admin/vinyl/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(query.trim() && { query: query.trim() }),
          ...(artist.trim() && { artist: artist.trim() }),
          ...(title.trim() && { title: title.trim() }),
          ...(catno.trim() && { catno: catno.trim() }),
          ...(barcode.trim() && { barcode: barcode.trim() }),
          vinylOnly,
        }),
      });
      if (response.status === 401) {
        window.location.assign(adminLoginPath("/admin"));
        return;
      }
      const payload = await response.json().catch(() => null);
      if (!response.ok) {
        setError(payload?.error ?? "Discogs search failed.");
        return;
      }
      setCandidates(Array.isArray(payload?.candidates) ? payload.candidates : []);
      setSearchedOnce(true);
    } catch {
      setError("Couldn’t reach albumlog. Try again.");
    } finally {
      setSearching(false);
    }
  }

  async function handleIdentify() {
    if (!photos.length) {
      setError("Add a photo of the front sleeve, back tracklist, or label first.");
      return;
    }
    setIdentifying(true);
    setError("");
    setSelectedRelease(null);
    try {
      const form = new FormData();
      for (const photo of photos) form.append("photos", photo.file);
      const response = await fetch("/api/admin/vinyl/scan", {
        method: "POST",
        body: form,
      });
      if (response.status === 401) {
        window.location.assign(adminLoginPath("/admin"));
        return;
      }
      const payload = await response.json().catch(() => null);
      if (!response.ok || !payload?.album?.id) {
        setError(payload?.error ?? "Couldn’t start sleeve scan.");
        return;
      }
      for (const photo of photos) URL.revokeObjectURL(photo.previewUrl);
      setPhotos([]);
      setExtracted(null);
      resetSelection();
      onOpenChange(false);
      router.push(`/admin/albums/${payload.album.id}`);
    } catch {
      setError("Couldn’t reach albumlog. Try again.");
    } finally {
      setIdentifying(false);
    }
  }

  async function inspectRelease(discogsId: string) {
    setLoadingReleaseId(discogsId);
    setError("");
    try {
      const response = await fetch("/api/admin/vinyl/release", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ discogsId }),
      });
      if (response.status === 401) {
        window.location.assign(adminLoginPath("/admin"));
        return;
      }
      const payload = await response.json().catch(() => null);
      if (!response.ok || !payload?.release) {
        setError(payload?.error ?? "Couldn’t load Discogs release details.");
        return;
      }
      setSelectedRelease(payload.release);
      setExistingMatch(payload.existingMatch ?? null);
      setLinkMode(payload.existingMatch ? "existing" : "new");
    } catch {
      setError("Couldn’t reach albumlog. Try again.");
    } finally {
      setLoadingReleaseId(null);
    }
  }

  async function submitTrack(startMode: "in_progress" | "pending_review") {
    if (!selectedRelease || submitting) return;
    setSubmitting(true);
    setError("");
    try {
      const useExisting = Boolean(existingMatch && linkMode === "existing");
      const response = await fetch("/api/admin/vinyl/track", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          discogsId: selectedRelease.discogsId,
          existingAlbumId: useExisting ? existingMatch!.id : null,
          startMode,
        }),
      });
      if (response.status === 401) {
        window.location.assign(adminLoginPath("/admin"));
        return;
      }
      const payload = await response.json().catch(() => null);
      if (!response.ok) {
        setError(payload?.error ?? "Couldn’t start vinyl tracking.");
        return;
      }
      const albumTitle = payload?.album?.title ?? selectedRelease.title;
      const message = payload?.loggedSpin
        ? `Logged vinyl spin for ${albumTitle}.`
        : `Now tracking ${albumTitle} on vinyl. Previews and embeddings queued.`;
      resetSelection();
      onOpenChange(false);
      onTracked(message);
    } catch {
      setError("Couldn’t reach albumlog. Try again.");
    } finally {
      setSubmitting(false);
    }
  }

  function copyExtractionToSearch() {
    if (!extracted) return;
    setArtist(extracted.artist ?? "");
    setTitle(extracted.title ?? "");
    setCatno(extracted.catno ?? "");
    setBarcode(extracted.barcode ?? "");
    setQuery("");
    setShowFilters(true);
    setTab("search");
  }

  const useExistingMatch = Boolean(existingMatch && linkMode === "existing");
  const existingAlreadyPublished = Boolean(
    useExistingMatch && (existingMatch?.status === "reviewed" || existingMatch?.status === "pending_review"),
  );
  const trackGroups = selectedRelease ? groupTracksForDisplay(selectedRelease.tracks) : [];

  return (
    <Dialog open={open} onOpenChange={(next) => {
      if (!next) resetSelection();
      onOpenChange(next);
    }}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Disc3 className="size-5" aria-hidden />
            Track a vinyl
          </DialogTitle>
          <DialogDescription>
            Find a pressing on Discogs or scan front/back sleeve photos. Previews and audio vectors are fetched automatically.
          </DialogDescription>
        </DialogHeader>

        {!discogsConfigured && (
          <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            Discogs credentials (`DISCOGS_TOKEN`) are not configured on the server.
          </p>
        )}

        {error && (
          <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
            {error}
          </p>
        )}

        {selectedRelease ? (
          <div className="grid gap-4">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="w-fit px-2"
              disabled={submitting}
              onClick={resetSelection}
            >
              <ArrowLeft className="size-4" aria-hidden />
              Back to results
            </Button>

            <div className="flex items-start gap-3.5 rounded-lg border border-border bg-card p-3.5">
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
                  {selectedRelease.country && (
                    <span className="rounded bg-muted px-1.5 py-0.5">{selectedRelease.country}</span>
                  )}
                  {selectedRelease.recordLabel && (
                    <span className="rounded bg-muted px-1.5 py-0.5">{selectedRelease.recordLabel}</span>
                  )}
                  {selectedRelease.catno && (
                    <span className="rounded bg-muted px-1.5 py-0.5 font-mono">{selectedRelease.catno}</span>
                  )}
                  {selectedRelease.formatSummary && (
                    <span className="rounded bg-muted px-1.5 py-0.5">{selectedRelease.formatSummary}</span>
                  )}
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
                      Attach pressing &amp; vinyl sides without duplicating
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
                      <span>Add as new album</span>
                    </div>
                    <p className="mt-0.5 text-[0.7rem] text-muted-foreground">
                      Create a separate catalog entry for this LP
                    </p>
                  </button>
                </div>
              </div>
            )}

            <div className="rounded-lg border border-border bg-card p-3">
              <div className="mb-2 flex items-baseline justify-between">
                <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  Tracklist ({selectedRelease.tracks.length})
                </h4>
                <span className="font-mono text-xs text-muted-foreground">Discogs #{selectedRelease.discogsId}</span>
              </div>
              {trackGroups.length ? (
                <div className="max-h-60 space-y-2.5 overflow-y-auto pr-1 text-sm">
                  {trackGroups.map((group) => (
                    <div key={group.key}>
                      {group.label && (
                        <p className="mb-1 font-mono text-[0.7rem] font-semibold uppercase tracking-wider text-primary">
                          {group.label}
                        </p>
                      )}
                      <ol className="space-y-1">
                        {group.tracks.map((track) => (
                          <li
                            key={`${track.discNumber}-${track.trackNumber}`}
                            className="flex items-baseline gap-2.5 text-xs"
                          >
                            <span className="w-7 shrink-0 text-right font-mono text-muted-foreground">
                              {formatTrackSlot(track)}
                            </span>
                            <span className="min-w-0 flex-1 truncate">{track.title}</span>
                            {track.durationMs && (
                              <span className="shrink-0 font-mono text-muted-foreground">
                                {formatDuration(track.durationMs)}
                              </span>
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
                <Button
                  type="button"
                  disabled={submitting}
                  onClick={() => submitTrack("pending_review")}
                >
                  {submitting && <Loader2 className="size-4 animate-spin" aria-hidden />}
                  Log vinyl spin
                </Button>
              ) : (
                <>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={submitting}
                    onClick={() => submitTrack("pending_review")}
                  >
                    Log &amp; review now
                  </Button>
                  <Button
                    type="button"
                    disabled={submitting}
                    onClick={() => submitTrack("in_progress")}
                  >
                    {submitting && <Loader2 className="size-4 animate-spin" aria-hidden />}
                    Start tracking on vinyl
                  </Button>
                </>
              )}
            </div>
          </div>
        ) : (
          <div className="grid gap-4">
            <Tabs value={tab} onValueChange={(next) => setTab(next as "search" | "scan")}>
              <TabsList className="grid w-full grid-cols-2">
                <TabsTrigger value="search">
                  <Search className="size-4" aria-hidden />
                  Search Discogs
                </TabsTrigger>
                <TabsTrigger value="scan">
                  <Camera className="size-4" aria-hidden />
                  Scan sleeve photos
                </TabsTrigger>
              </TabsList>

              <TabsContent value="search" className="mt-3">
                <form onSubmit={handleSearch} className="grid gap-3">
                  <div className="flex gap-2">
                    <Input
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      placeholder="Artist, album, catalog #, barcode, or Discogs URL…"
                      aria-label="Discogs search query"
                      disabled={!discogsConfigured || searching}
                    />
                    <Button type="submit" disabled={!discogsConfigured || searching}>
                      {searching ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <Search className="size-4" aria-hidden />}
                      Search
                    </Button>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <label className="inline-flex items-center gap-2 text-muted-foreground">
                      <input
                        type="checkbox"
                        checked={vinylOnly}
                        onChange={(e) => setVinylOnly(e.target.checked)}
                        className="rounded border-border"
                      />
                      Vinyl pressings only
                    </label>
                    <button
                      type="button"
                      className="text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
                      onClick={() => setShowFilters((v) => !v)}
                    >
                      {showFilters ? "Hide pressing fields" : "Filter by artist / cat# / barcode"}
                    </button>
                  </div>
                  {showFilters && (
                    <div className="grid gap-2.5 rounded-lg border border-border bg-muted/30 p-3 sm:grid-cols-2">
                      <div className="grid gap-1">
                        <Label htmlFor="vinyl-artist" className="text-xs">Artist</Label>
                        <Input id="vinyl-artist" value={artist} onChange={(e) => setArtist(e.target.value)} placeholder="e.g. Pink Floyd" />
                      </div>
                      <div className="grid gap-1">
                        <Label htmlFor="vinyl-title" className="text-xs">Album title</Label>
                        <Input id="vinyl-title" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Wish You Were Here" />
                      </div>
                      <div className="grid gap-1">
                        <Label htmlFor="vinyl-catno" className="text-xs">Catalog #</Label>
                        <Input id="vinyl-catno" value={catno} onChange={(e) => setCatno(e.target.value)} placeholder="e.g. SHVL 814" />
                      </div>
                      <div className="grid gap-1">
                        <Label htmlFor="vinyl-barcode" className="text-xs">Barcode / UPC</Label>
                        <Input id="vinyl-barcode" value={barcode} onChange={(e) => setBarcode(e.target.value)} placeholder="e.g. 5099902988016" />
                      </div>
                    </div>
                  )}
                </form>
              </TabsContent>

              <TabsContent value="scan" className="mt-3 grid gap-3">
                {!vinylVisionConfigured && (
                  <div className="rounded-lg border border-border bg-muted/40 p-3 text-xs text-muted-foreground">
                    <p className="font-medium text-foreground">Vision endpoint not configured yet</p>
                    <p className="mt-1">
                      Set <code className="font-mono">VINYL_VISION_BASE_URL</code>,{" "}
                      <code className="font-mono">VINYL_VISION_API_KEY</code>, and optionally{" "}
                      <code className="font-mono">VINYL_VISION_MODEL</code> to enable automatic sleeve identification via CPA.
                    </p>
                  </div>
                )}

                <p className="text-xs text-muted-foreground">
                  Tip: snap the <strong className="text-foreground">front sleeve</strong>, <strong className="text-foreground">back sleeve</strong> (barcode &amp; cat#), and <strong className="text-foreground">center label</strong> to narrow down the exact pressing &amp; year.
                </p>

                <div className="flex flex-wrap gap-2">
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="image/*"
                    multiple
                    className="hidden"
                    onChange={(e) => {
                      addPhotos(e.target.files);
                      e.target.value = "";
                    }}
                  />
                  <input
                    ref={cameraInputRef}
                    type="file"
                    accept="image/*"
                    capture="environment"
                    className="hidden"
                    onChange={(e) => {
                      addPhotos(e.target.files);
                      e.target.value = "";
                    }}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    disabled={photos.length >= 4 || identifying}
                    onClick={() => cameraInputRef.current?.click()}
                  >
                    <Camera className="size-4" aria-hidden />
                    Take photo
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={photos.length >= 4 || identifying}
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <Upload className="size-4" aria-hidden />
                    Upload front / back ({photos.length}/4)
                  </Button>
                  <Button
                    type="button"
                    className="ml-auto"
                    disabled={!vinylVisionConfigured || !discogsConfigured || !photos.length || identifying}
                    onClick={handleIdentify}
                  >
                    {identifying ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <Sparkles className="size-4" aria-hidden />}
                    Identify pressing
                  </Button>
                </div>

                {photos.length > 0 && (
                  <div className="grid grid-cols-4 gap-2">
                    {photos.map((photo, index) => (
                      <div key={photo.id} className="relative aspect-square overflow-hidden rounded-md border border-border bg-muted">
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img
                          src={photo.previewUrl}
                          alt={`Sleeve photo ${index + 1}`}
                          className="size-full object-cover"
                        />
                        <button
                          type="button"
                          onClick={() => removePhoto(photo.id)}
                          aria-label={`Remove photo ${index + 1}`}
                          className="absolute top-1 right-1 rounded-full bg-background/85 p-1 text-foreground shadow-sm hover:bg-background"
                        >
                          <X className="size-3" aria-hidden />
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                {extracted && (
                  <div className="rounded-lg border border-border bg-muted/30 p-3 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-foreground">Detected from sleeve</span>
                      <button
                        type="button"
                        onClick={copyExtractionToSearch}
                        className="text-primary underline-offset-4 hover:underline"
                      >
                        Edit &amp; re-search
                      </button>
                    </div>
                    <div className="mt-1.5 flex flex-wrap gap-1.5 text-muted-foreground">
                      {extracted.artist && <span className="rounded bg-background px-1.5 py-0.5">Artist: {extracted.artist}</span>}
                      {extracted.title && <span className="rounded bg-background px-1.5 py-0.5">Title: {extracted.title}</span>}
                      {extracted.catno && <span className="rounded bg-background px-1.5 py-0.5 font-mono">Cat#: {extracted.catno}</span>}
                      {extracted.barcode && <span className="rounded bg-background px-1.5 py-0.5 font-mono">Barcode: {extracted.barcode}</span>}
                      {extracted.label && <span className="rounded bg-background px-1.5 py-0.5">Label: {extracted.label}</span>}
                      {extracted.year && <span className="rounded bg-background px-1.5 py-0.5 font-mono">{extracted.year}</span>}
                    </div>
                  </div>
                )}
              </TabsContent>
            </Tabs>

            {candidates.length > 0 ? (
              <div className="grid gap-1.5">
                <p className="text-xs font-medium text-muted-foreground">
                  Pick the matching pressing ({candidates.length})
                </p>
                <ul className="max-h-72 divide-y divide-border overflow-y-auto rounded-lg border border-border bg-card">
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
                            {item.artist && (
                              <div className="truncate text-xs text-muted-foreground">{item.artist}</div>
                            )}
                            <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[0.7rem] text-muted-foreground">
                              {item.year && <span className="rounded bg-muted px-1.5 py-0.5 font-mono">{item.year}</span>}
                              {item.country && <span className="rounded bg-muted px-1.5 py-0.5">{item.country}</span>}
                              {item.label && <span className="rounded bg-muted px-1.5 py-0.5">{item.label}</span>}
                              {item.catno && <span className="rounded bg-muted px-1.5 py-0.5 font-mono">{item.catno}</span>}
                              {item.format.filter((f) => f.toLowerCase() !== "vinyl").slice(0, 3).map((tag) => (
                                <span key={tag} className="rounded border border-border px-1.5 py-0.5">{tag}</span>
                              ))}
                              {item.existingMatch && (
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
              </div>
            ) : searchedOnce && !searching && !identifying ? (
              <p className="rounded-lg border border-border bg-muted/30 px-3.5 py-4 text-center text-xs text-muted-foreground">
                No matching Discogs pressings found. Try unchecking “Vinyl pressings only” or pasting the Discogs release URL directly.
              </p>
            ) : null}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
