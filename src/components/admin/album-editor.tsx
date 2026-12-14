"use client";

import { ArrowLeft, Check, ChevronDown, Heart, ListMusic, LockKeyhole, RefreshCw, Save, X } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import { AdminArtwork } from "@/components/admin/admin-artwork";
import {
  albumPatch, emptyAlbum, providerLabels, toAlbumDraft, type AlbumDraft, type AlbumProviderField, type DraftTrack,
} from "@/components/admin/album-draft";
import { AlbumLinksField, LastfmListenersField, RatingField, ReviewField, TracklistField } from "@/components/admin/album-editor-fields";
import { AlbumStatusPanel } from "@/components/admin/album-status-panel";
import { ArtworkField, cmsRequest, Field, LockButton } from "@/components/admin/cms-controls";
import { VinylPhotosPanel } from "@/components/admin/vinyl-photos-panel";
import { VinylScanPanel } from "@/components/admin/vinyl-scan-panel";
import { YouTubeAudioPicker } from "@/components/admin/youtube-audio-picker";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import type { AlbumDetail } from "@/lib/admin-cms";
import { releaseTypeLabels, statusLabels } from "@/lib/cms-labels";
import { albumProviderFields, isProviderFieldLocked, mergeManualLocks } from "@/lib/field-locks";
import { mediaUrl } from "@/lib/media-path";
import { cn } from "@/lib/utils";
import { parseVinylPhotos, parseVinylScanState } from "@/lib/vinyl-scan-types";

const textFields = [
  ["title", "Title"],
  ["releaseDate", "Release date"],
  ["spotifyUrl", "Spotify URL"],
  ["lastfmUrl", "Last.fm URL"],
  ["mbid", "MusicBrainz ID"],
] as const;
const numberFields = [
  ["releaseYear", "Release year"],
  ["totalTracks", "Track count"],
  ["lengthMs", "Length (ms)"],
] as const;
const otherFields = [
  ["sortTitle", "Sort title"], ["slug", "Slug"], ["spotifyId", "Spotify ID"],
  ["discogsId", "Discogs ID"], ["appleMusicId", "Apple Music ID"],
] as const;
const coverFields = ["coverPath", "coverUrl"] as const;
const selectClass = "h-11 w-full rounded-md border border-input bg-card px-3 text-base md:text-sm";

export function AlbumEditor({ album }: { album?: AlbumDetail }) {
  const router = useRouter();
  const [prevAlbum, setPrevAlbum] = useState(album);
  const [saved, setSaved] = useState(album ?? emptyAlbum);
  const [draft, setDraft] = useState(() => toAlbumDraft(album ?? emptyAlbum));
  const [unlockAll, setUnlockAll] = useState(false);
  if (album && album !== prevAlbum) {
    setPrevAlbum(album);
    const wasDirty = Object.keys(albumPatch(saved, draft, unlockAll)).length > 0;
    setSaved(album);
    if (!wasDirty) {
      setDraft(toAlbumDraft(album));
      setUnlockAll(false);
    }
  }
  const [tab, setTab] = useState("review");
  const [action, setAction] = useState<"save" | "refresh" | "delete" | null>(null);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [toast, setToast] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [removeFromSpotify, setRemoveFromSpotify] = useState(false);
  const [spotifyLibraryState, setSpotifyLibraryState] = useState<"idle" | "checking" | "in" | "out" | "unavailable">(
    album?.id && album?.spotifyId ? "checking" : "idle",
  );
  const [youtubeOpen, setYoutubeOpen] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const deleteDialog = useRef<HTMLDialogElement>(null);
  const nextTrack = useRef(0);
  const nextLink = useRef(0);
  const creating = !saved.id;
  const vinylScan = creating ? null : parseVinylScanState(saved.providerMeta);
  const vinylPhotos = creating ? [] : parseVinylPhotos(saved.providerMeta);
  const showVinylPhotosPanel = !creating && !vinylScan && (
    vinylPhotos.length > 0 || Boolean(saved.discogsId) || Boolean(saved.providerMeta?.vinylPressing)
  );
  const allTracksHavePreviews = saved.tracks.length > 0 && saved.tracks.every((track) => Boolean(track.previewUrl));
  const busy = action !== null || uploading;
  const endpoint = creating ? "/api/admin/albums" : `/api/admin/albums/${saved.id}`;
  const patch = albumPatch(saved, draft, unlockAll);
  const dirty = Object.keys(patch).length > 0;
  const lockLabels = new Set(albumProviderFields
    .filter((field) => isProviderFieldLocked(draft.lockedFields, field)).map((field) => providerLabels[field]));
  const pendingReview = !creating && saved.status === "pending_review";
  const deleteLabel = removeFromSpotify ? "Remove from Spotify Library & Delete" : "Delete album";

  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        if (!deleteDialog.current?.open) form.current?.requestSubmit();
      }
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(""), 8000);
    return () => window.clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    if (creating || !saved.spotifyId) return;
    const controller = new AbortController();
    fetch(`/api/admin/albums/${saved.id}/library`, { cache: "no-store", signal: controller.signal })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { inLibrary?: boolean | null; checked?: boolean } | null) => {
        if (controller.signal.aborted) return;
        if (data?.checked && data.inLibrary === true) setSpotifyLibraryState("in");
        else if (data?.checked && data.inLibrary === false) setSpotifyLibraryState("out");
        else setSpotifyLibraryState("unavailable");
      })
      .catch(() => {
        if (!controller.signal.aborted) setSpotifyLibraryState("unavailable");
      });
    return () => controller.abort();
  }, [creating, saved.id, saved.spotifyId]);

  function edit(values: Partial<AlbumDraft>, fields: readonly AlbumProviderField[] = []) {
    setDraft((current) => ({
      ...current,
      ...values,
      lockedFields: fields.length ? mergeManualLocks(current.lockedFields, fields) : current.lockedFields,
    }));
  }

  function lock(label: string, ...fields: AlbumProviderField[]) {
    const locked = fields.some((field) => isProviderFieldLocked(draft.lockedFields, field));
    return creating ? undefined : (
      <LockButton label={label.toLowerCase()} locked={locked} onToggle={() => {
        setDraft((current) => ({
          ...current,
          lockedFields: mergeManualLocks(current.lockedFields, [], Object.fromEntries(fields.map((field) => [field, !locked]))),
        }));
      }} />
    );
  }

  async function persist(markReviewed = false) {
    if (!draft.title.trim()) {
      setTab("provider");
      throw new Error("Enter an album title.");
    }

    const { album: result } = await cmsRequest<{ album: AlbumDetail }>(endpoint, creating ? "POST" : "PATCH", {
      ...patch,
      ...(creating && { title: draft.title }),
      ...(markReviewed && { status: "reviewed" }),
    });
    setSaved(result);
    setDraft(toAlbumDraft(result));
    setUnlockAll(false);
    return result;
  }

  async function save(markReviewed = false) {
    if (busy || (!creating && !dirty && !markReviewed)) return;
    setAction("save");
    setError("");
    setNotice("");
    try {
      const result = await persist(markReviewed);
      if (creating) router.replace(`/admin/albums/${result.id}`);
      else setNotice(markReviewed ? "Album marked reviewed." : "Changes saved.");
    } catch (error) {
      setError(error instanceof Error ? error.message : "Couldn’t save album.");
    } finally {
      setAction(null);
    }
  }

  async function refresh() {
    if (busy) return;
    setAction("refresh");
    setError("");
    setNotice("");
    setToast("");
    try {
      if (dirty) await persist();
      const result = await cmsRequest<{
        album: AlbumDetail;
        appliedFields: string[];
        skippedLockedFields: string[];
        warnings: string[];
      }>(`${endpoint}/enrich`, "POST", { includeFallbacks: false });
      setSaved(result.album);
      setDraft(toAlbumDraft(result.album));
      const labels = (fields: string[]) => [...new Set(fields.map((field) =>
        providerLabels[field as AlbumProviderField] ?? field,
      ))];
      const updated = labels(result.appliedFields);
      const locked = labels(result.skippedLockedFields);
      setToast([
        updated.length ? `Updated ${updated.join(", ")}.` : "No provider changes.",
        locked.length ? `Skipped locked fields: ${locked.join(", ")}.` : "",
        ...result.warnings,
      ].filter(Boolean).join(" "));
    } catch (error) {
      setError(error instanceof Error ? error.message : "Couldn’t refresh provider metadata.");
    } finally {
      setAction(null);
    }
  }

  function confirmDelete(fromSpotify: boolean) {
    setRemoveFromSpotify(fromSpotify);
    setConfirmation("");
    setError("");
    deleteDialog.current?.showModal();
  }

  async function remove() {
    if (busy || confirmation.trim().toLowerCase() !== saved.title.trim().toLowerCase()) return;
    setAction("delete");
    setError("");
    try {
      if (removeFromSpotify) {
        await cmsRequest(`${endpoint}/library`, "POST", { action: "remove" });
      } else {
        await cmsRequest(endpoint, "DELETE");
      }
      deleteDialog.current?.close();
      router.replace("/admin/albums");
    } catch (error) {
      setError(error instanceof Error ? error.message : "Couldn’t delete album.");
    } finally {
      setAction(null);
    }
  }

  function updateTracks(next: DraftTrack[], autoLock = true) {
    edit({ tracks: next }, autoLock ? ["tracks"] : []);
  }

  const status = (
    <Field id="album-status" label="Status">
      <select id="album-status" className={selectClass} value={draft.status}
        onChange={(event) => edit({ status: event.target.value as AlbumDetail["status"] })}>
        {Object.entries(statusLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select>
    </Field>
  );

  const tracklist = (
    <TracklistField
      items={draft.tracks}
      lock={lock("tracklist", "tracks")}
      onAdd={() => {
        const discNumber = Math.max(1, ...draft.tracks.map((track) => track.discNumber));
        const trackNumber = Math.max(0, ...draft.tracks.filter((track) => track.discNumber === discNumber)
          .map((track) => track.trackNumber)) + 1;
        updateTracks([...draft.tracks, {
          key: `new-track-${++nextTrack.current}`, title: "", position: null, discNumber, trackNumber,
          durationMs: null, explicit: false, spotifyId: null, previewUrl: null, highlight: false,
          deezerRank: null, lastfmListeners: null, lastfmPlaycount: null, bpm: null, musicalKey: null,
          loudnessDb: null, audioFeatures: null, spotifyLiked: false,
          hasEffnetVec: false, hasClapVec: false, effnetVecPreview: null, clapVecPreview: null,
        }]);
      }}
      onEdit={(key, values) => updateTracks(draft.tracks.map((track) => track.key === key ? { ...track, ...values } : track))}
      onHighlight={(key) => updateTracks(draft.tracks.map((track) => (
        track.key === key ? { ...track, highlight: !track.highlight } : track
      )), false)}
      onRemove={(key) => updateTracks(draft.tracks.filter((track) => track.key !== key))}
    />
  );

  function providerText([field, label]: typeof textFields[number]) {
    return (
      <Field key={field} id={`album-${field}`} label={label} lock={lock(label, field)}
        hint={field === "releaseDate" ? "YYYY, YYYY-MM, or YYYY-MM-DD" : undefined}>
        <Input
          id={`album-${field}`} className="h-11" value={draft[field] ?? ""}
          onChange={(event) => edit({ [field]: field === "title" ? event.target.value : event.target.value || null }, [field])}
        />
      </Field>
    );
  }

  const metadata = (
    <section className="admin-editor-panel space-y-3">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
        <h2 className="admin-display text-3xl">{creating ? "Album details" : "Provider metadata"}</h2>
        {!creating && (
          <Button type="button" variant="ghost" className="min-h-11" disabled={lockLabels.size === 0 &&
            !Object.values(draft.lockedFields).some(Boolean)} onClick={() => {
            setDraft((current) => ({ ...current, lockedFields: {} }));
            setUnlockAll(true);
          }}>Unlock all</Button>
        )}
      </header>
      {!creating && (
        <p className={cn("text-xs text-muted-foreground", lockLabels.size > 0 && "text-[var(--admin-amber)]")}>
          {lockLabels.size ? `${lockLabels.size} locked` : "Editing a provider field locks it."}
        </p>
      )}
      <ArtworkField
        label="Cover art" path={draft.coverPath} url={draft.coverUrl} lock={lock("cover art", ...coverFields)}
        uploading={uploading} onUploading={setUploading} onError={setError}
        onChange={(coverPath, coverUrl) => edit({ coverPath, coverUrl }, coverFields)}
      />
      {providerText(textFields[0])}
      {([["artists", "artist"], ["genres", "genre"]] as const).map(([field, singular]) => (
        <AlbumLinksField key={field} label={providerLabels[field]} singular={singular}
          items={draft[field]} lock={lock(providerLabels[field], field)} ordered={field === "artists"}
          onAdd={() => edit({ [field]: [...draft[field], { key: `new-${nextLink.current++}`, name: "" }] })}
          onChange={(items) => edit({ [field]: items }, [field])} />
      ))}
      <div className="grid gap-3 sm:grid-cols-2">
        <Field id="album-type" label="Release type" lock={lock("release type", "releaseType")}>
          <select id="album-type" className={selectClass} value={draft.releaseType}
            onChange={(event) => edit({ releaseType: event.target.value as AlbumDetail["releaseType"] }, ["releaseType"])}>
            {Object.entries(releaseTypeLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </Field>
        {providerText(textFields[1])}
      </div>
      {creating ? (
        <>
          {status}
          <label className="inline-flex min-h-11 items-center gap-2">
            <input type="checkbox" className="size-4 accent-primary" checked={draft.unreleased}
              onChange={(event) => edit({ unreleased: event.target.checked })} />
            Unreleased
          </label>
        </>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3">
            {numberFields.map(([field, label]) => (
              <Field key={field} id={`album-${field}`} label={label} lock={lock(label, field)}>
                <Input
                  id={`album-${field}`} type="number" min={0} className="h-11" value={draft[field] ?? ""}
                  onChange={(event) => edit({ [field]: event.target.value === "" ? null : Number(event.target.value) }, [field])}
                />
              </Field>
            ))}
            <LastfmListenersField value={draft.lastfmPlaycount}
              lock={lock(providerLabels.lastfmPlaycount, "lastfmPlaycount")}
              onChange={(lastfmPlaycount) => edit({ lastfmPlaycount }, ["lastfmPlaycount"])} />
            <Field id="album-explicit" label="Explicit release" lock={lock("explicit release", "explicit")}>
              <div className="flex min-h-11 items-center">
                <input type="checkbox" id="album-explicit" className="size-4 accent-primary" checked={draft.explicit}
                  onChange={(event) => edit({ explicit: event.target.checked }, ["explicit"])} />
              </div>
            </Field>
          </div>
          {textFields.slice(2).map(providerText)}
          <details className="border-t border-border">
            <summary className="flex min-h-11 items-center gap-2 font-medium">
              <ChevronDown size={16} aria-hidden />Catalog identifiers
            </summary>
            <div className="grid gap-2">
              {otherFields.map(([field, label]) => (
                <Field key={field} id={`album-${field}`} label={label}
                  lock={field === "discogsId" || field === "appleMusicId" ? lock(label, field) : undefined}>
                  <Input id={`album-${field}`} className="h-11" value={draft[field] ?? ""}
                    onChange={(event) => edit(
                      { [field]: field === "slug" ? event.target.value : event.target.value || null },
                      field === "discogsId" || field === "appleMusicId" ? [field] : [],
                    )} />
                </Field>
              ))}
            </div>
          </details>
        </>
      )}
    </section>
  );

  return (
    <article>
      <Button
        type="button"
        variant="ghost"
        className="mb-3 -ml-2 inline-flex min-h-11 items-center gap-2 px-2 text-muted-foreground hover:text-foreground"
        onClick={() => {
          if (typeof window !== "undefined" && window.history.length > 1) router.back();
          else router.push("/admin/albums");
        }}
      >
        <ArrowLeft size={16} aria-hidden />Back
      </Button>
      <header className="mb-6 flex flex-wrap items-center gap-4 border-b border-border pb-5 sm:gap-6">
        {!creating && (
          <AdminArtwork url={mediaUrl(draft.coverPath) ?? draft.coverUrl} className="w-16 sm:w-24" />
        )}
        <div className="min-w-40 flex-1">
          {!creating && (
            <div className="mb-1 flex flex-wrap items-center gap-2">
              <span className="admin-cms-chip bg-accent text-primary">{statusLabels[saved.status]}</span>
              {saved.listenCount > 0 && <span className="admin-cms-chip bg-muted">{saved.listenCount} {saved.listenCount === 1 ? "listen" : "listens"}</span>}
              {lockLabels.size > 0 && (
                <span className="admin-cms-chip bg-[var(--admin-amber-bg)] text-[var(--admin-amber)]">
                  <LockKeyhole size={12} aria-hidden />{lockLabels.size} locked
                </span>
              )}
            </div>
          )}
          <h1 className="admin-display break-words text-4xl leading-none sm:text-5xl">
            {creating ? "Add album" : draft.title || saved.title}
          </h1>
          {!creating && draft.artists.some(({ name }) => name.trim()) && (
            <p className="mt-1.5 break-words text-muted-foreground">
              {draft.artists.map(({ name }) => name.trim()).filter(Boolean).join(", ")}
            </p>
          )}
        </div>
        {!creating && (
          <Button type="button" variant="outline" className="min-h-11" disabled={busy}
            onClick={refresh} title={dirty ? "Save changes and fetch metadata" : undefined}>
            <RefreshCw aria-hidden />{action === "refresh" ? "Fetching metadata…" : "Fetch metadata"}
          </Button>
        )}
      </header>
      {!creating && (
        <>
          {vinylScan && (
            <VinylScanPanel
              albumId={saved.id}
              scan={vinylScan}
              onApplied={(message) => setToast(message)}
            />
          )}
          <AlbumStatusPanel key={`${saved.id}-${saved.updatedAt}`} album={saved} disabled={busy} />
          {!vinylScan && (
            allTracksHavePreviews ? (
              <div className="mb-5">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  aria-expanded={youtubeOpen}
                  onClick={() => setYoutubeOpen((open) => !open)}
                  className="h-9 gap-2 text-xs text-muted-foreground hover:text-foreground"
                >
                  <ListMusic className="size-3.5" aria-hidden />
                  All {saved.tracks.length} tracks have previews · YouTube audio override
                  <ChevronDown className={cn("size-3.5 transition-transform", youtubeOpen && "rotate-180")} aria-hidden />
                </Button>
                {youtubeOpen && (
                  <div className="mt-2.5">
                    <YouTubeAudioPicker
                      endpoint={endpoint}
                      albumTitle={saved.title}
                      existingTracks={saved.tracks.map(({ id, discNumber, trackNumber, title }) => ({
                        id, discNumber, trackNumber, title,
                      }))}
                      initialQuery={[saved.artists.find(({ role }) => role === "primary")?.name ?? saved.artists[0]?.name, saved.title]
                        .filter(Boolean).join(" ")}
                      initialAudioSourceUrl={saved.audioSourceUrl}
                      disabled={busy}
                    />
                  </div>
                )}
              </div>
            ) : (
              <YouTubeAudioPicker
                endpoint={endpoint}
                albumTitle={saved.title}
                existingTracks={saved.tracks.map(({ id, discNumber, trackNumber, title }) => ({
                  id, discNumber, trackNumber, title,
                }))}
                initialQuery={[saved.artists.find(({ role }) => role === "primary")?.name ?? saved.artists[0]?.name, saved.title]
                  .filter(Boolean).join(" ")}
                initialAudioSourceUrl={saved.audioSourceUrl}
                disabled={busy}
              />
            )
          )}
        </>
      )}
      <form ref={form} noValidate onSubmit={(event) => { event.preventDefault(); void save(); }}>
        <fieldset disabled={busy} className="min-w-0">
          {creating ? (
            <div className="admin-editor-columns">
              {metadata}
              <div className="admin-editor-panel">{tracklist}</div>
            </div>
          ) : (
            <Tabs value={tab} onValueChange={setTab}>
              <TabsList aria-label="Album editor" className="admin-segment mb-3 grid w-full grid-cols-2 lg:hidden">
                <TabsTrigger value="review">Review &amp; Tracks</TabsTrigger>
                <TabsTrigger value="provider">Provider &amp; Locks</TabsTrigger>
              </TabsList>
              <div className="admin-editor-columns">
                <TabsContent value="review" forceMount className="min-w-0 space-y-4 data-[state=inactive]:max-lg:hidden">
                  <section className="admin-editor-panel space-y-4">
                    <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
                      <h2 className="admin-display text-3xl">Your review</h2>
                      <Button type="button" variant="outline" className="min-h-11" aria-pressed={draft.favorite}
                        onClick={() => edit({ favorite: !draft.favorite })}>
                        <Heart aria-hidden className={cn(draft.favorite && "fill-current text-primary")} />Favorite
                      </Button>
                    </header>
                    <RatingField rating={draft.rating} onChange={(rating) => edit({ rating })} />
                    <ReviewField value={draft.reviewBody ?? ""} onChange={(reviewBody) => edit({ reviewBody: reviewBody || null })} />
                    <Field id="album-notes" label="Notes">
                      <Textarea id="album-notes" value={draft.notes ?? ""} rows={3}
                        onChange={(event) => edit({ notes: event.target.value || null })} />
                    </Field>
                    {status}
                    <div className="flex flex-wrap gap-x-5">
                      {(["unreleased", "hidden"] as const).map((field) => (
                        <label key={field} className="flex min-h-11 items-center gap-2">
                          <input type="checkbox" checked={draft[field]} className="size-4 accent-primary"
                            onChange={(event) => edit({ [field]: event.target.checked })} />
                          {field === "hidden" ? "Hidden" : "Unreleased"}
                        </label>
                      ))}
                    </div>
                  </section>
                  <div className="admin-editor-panel">{tracklist}</div>
                  {showVinylPhotosPanel && (
                    <VinylPhotosPanel
                      albumId={saved.id}
                      photos={vinylPhotos}
                      disabled={busy}
                      onUseAsCover={(path) => {
                        edit({ coverPath: path, coverUrl: null }, coverFields);
                        setToast("Selected vinyl photo as cover art. Save changes to apply.");
                      }}
                    />
                  )}
                  <div className="flex flex-wrap items-center gap-2">
                    <Button type="button" variant="ghost" className="min-h-11 text-destructive" disabled={busy}
                      onClick={() => confirmDelete(false)}>Delete album</Button>
                    {saved.spotifyId && spotifyLibraryState === "in" && (
                      <Button type="button" variant="ghost" className="min-h-11 text-destructive" disabled={busy}
                        onClick={() => confirmDelete(true)}>Remove from Spotify Library &amp; Delete</Button>
                    )}
                    {saved.spotifyId && spotifyLibraryState === "out" && (
                      <span className="px-2 text-xs text-muted-foreground">Not in your Spotify library</span>
                    )}
                    {saved.spotifyId && spotifyLibraryState === "checking" && (
                      <span className="px-2 text-xs text-muted-foreground">Checking Spotify library…</span>
                    )}
                    {saved.spotifyId && spotifyLibraryState === "unavailable" && (
                      <span className="px-2 text-xs text-muted-foreground">Spotify library status unavailable</span>
                    )}
                  </div>
                </TabsContent>
                <TabsContent value="provider" forceMount className="min-w-0 data-[state=inactive]:max-lg:hidden">
                  {metadata}
                </TabsContent>
              </div>
            </Tabs>
          )}
        </fieldset>
        <footer className="admin-save-bar mt-5">
          {toast && (
            <div className="absolute right-0 bottom-[calc(100%+0.5rem)] flex w-max max-w-full items-center gap-2 rounded-md border border-border bg-card px-3 py-2 shadow-md">
              <p role="status" className="min-w-0 break-words">{toast}</p>
              <Button type="button" variant="ghost" size="icon" className="size-11 shrink-0" aria-label="Dismiss notification"
                onClick={() => setToast("")}><X aria-hidden /></Button>
            </div>
          )}
          <div className="min-w-0 flex-1">
            {error && <p role="alert" className="break-words text-sm text-destructive">{error}</p>}
            <p role="status" aria-live="polite" className="break-words text-sm text-muted-foreground">
              {notice || (!error && (dirty ? "Unsaved changes" : creating ? "" : "All changes saved"))}
            </p>
          </div>
          <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
            <kbd className="hidden font-mono text-xs text-muted-foreground sm:inline">⌘S</kbd>
            <Button type="submit" variant={pendingReview ? "outline" : "default"} className="min-h-11"
              disabled={busy || (!creating && !dirty)}>
              <Save aria-hidden />{action === "save" ? "Saving…" : creating ? "Create album" : pendingReview ? "Save draft" : "Save changes"}
            </Button>
            {pendingReview && (
              <Button type="button" className="min-h-11" disabled={busy} onClick={() => void save(true)}>
                <Check aria-hidden />Mark reviewed
              </Button>
            )}
          </div>
        </footer>
      </form>
      <dialog ref={deleteDialog} aria-labelledby="delete-album-title" className="admin-delete-dialog"
        onCancel={(event) => { if (action === "delete") event.preventDefault(); }}>
        <h2 id="delete-album-title" className="admin-display break-words text-3xl">Delete {saved.title}?</h2>
        <p className="mt-2 text-muted-foreground">This deletes the album, review, and listen history from albumlog.</p>
        {removeFromSpotify && <p className="mt-2 text-muted-foreground">It also removes the album from your Spotify library.</p>}
        <form className="mt-4 space-y-3" onSubmit={(event) => { event.preventDefault(); void remove(); }}>
          <Field id="delete-title" label={`Type “${saved.title}” to confirm`}>
            <Input id="delete-title" className="h-11" value={confirmation} disabled={action === "delete"}
              onChange={(event) => setConfirmation(event.target.value)} />
          </Field>
          {error && <p role="alert" className="text-destructive">{error}</p>}
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="outline" className="min-h-11" disabled={action === "delete"}
              onClick={() => deleteDialog.current?.close()}>Cancel</Button>
            <Button type="submit" variant="destructive" className="min-h-11 text-background"
              disabled={busy || confirmation.trim().toLowerCase() !== saved.title.trim().toLowerCase()}>{deleteLabel}</Button>
          </div>
        </form>
      </dialog>
    </article>
  );
}
