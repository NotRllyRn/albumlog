"use client";

import { ChevronRight, LockKeyhole, Plus, RefreshCw } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState, type FormEvent } from "react";

import { AdminArtwork } from "@/components/admin/admin-artwork";
import { ArtworkField, cmsRequest, Field, LockButton } from "@/components/admin/cms-controls";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { CmsArtist, CmsGenre } from "@/lib/admin-cms";
import { artistProviderFields, mergeManualLocks } from "@/lib/field-locks";
import { mediaUrl } from "@/lib/media-path";

type Artist = Pick<CmsArtist, "id" | "name" | "slug" | "imagePath" | "imageUrl" | "lockedFields" | "spotifyId" | "mbid" | "lastfmUrl">;
type Genre = Pick<CmsGenre, "id" | "name" | "slug" | "colorToken">;
type Item = Artist | Genre;
type ArtworkPreview = { candidateUrl: string; currentUrl: string | null; revision: string };
type ArtworkResult = { preview: ArtworkPreview } | { artist: Pick<Artist, "imagePath" | "imageUrl" | "spotifyId"> };
type LinkedAlbum = {
  id: string; title: string; status: string; releaseYear: number | null;
  coverPath: string | null; coverUrl: string | null; spotifyId: string | null;
};
const albumStatusLabel: Record<string, string> = {
  reviewed: "Reviewed",
  pending_review: "Pending review",
  in_progress: "In progress",
  listen_to: "Listen-to",
};

const blankArtist: Artist = {
  id: "", name: "", slug: "", imagePath: null, imageUrl: null, lockedFields: {}, spotifyId: null, mbid: null, lastfmUrl: null,
};
const blankGenre: Genre = { id: "", name: "", slug: "", colorToken: null };

function isArtist(item: Item): item is Artist {
  return "lockedFields" in item;
}

function editedItem(draft: Item, original: Item) {
  const previous = new Map(Object.entries(original));
  const changed = Object.fromEntries(Object.entries(draft).filter(([field, value]) => (
    field !== "id" && field !== "lockedFields" && value !== previous.get(field)
  )));

  if (isArtist(draft) && isArtist(original)) {
    const locks = artistProviderFields.flatMap((field) => {
      const locked = draft.lockedFields[field] === true;
      const edited = field === "image" ? "imagePath" in changed || "imageUrl" in changed : field in changed;
      return edited || locked !== (original.lockedFields[field] === true) ? [[field, locked] as const] : [];
    });
    if (locks.length) changed.lockedFields = Object.fromEntries(locks);
  }

  return changed;
}

export function TaxonomyEditor({ kind, items }: { kind: "artist" | "genre"; items: Item[] }) {
  const [prevItems, setPrevItems] = useState(items);
  const [rows, setRows] = useState(items);
  if (items !== prevItems) {
    setPrevItems(items);
    setRows(items);
  }
  const [original, setOriginal] = useState<Item | null>(null);
  const [draft, setDraft] = useState<Item | null>(null);
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [fetchingArtwork, setFetchingArtwork] = useState(false);
  const [artworkPreview, setArtworkPreview] = useState<ArtworkPreview | null>(null);
  const [linkedAlbumsState, setLinkedAlbumsState] = useState<{ artistId: string; items: LinkedAlbum[] | null } | null>(null);
  const [linkedAlbumsAttempt, setLinkedAlbumsAttempt] = useState(0);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const artworkDialog = useRef<HTMLDialogElement>(null);
  const isArtists = kind === "artist";
  const heading = isArtists ? "Artists" : "Genres";
  const endpoint = `/api/admin/${kind}s`;
  const disabled = busy || uploading || fetchingArtwork;
  const visible = rows.filter((row) => row.name.toLowerCase().includes(search.trim().toLowerCase()));
  const artworkNeedsSave = draft && original && isArtist(draft) && isArtist(original) && (
    draft.name !== original.name || draft.spotifyId !== original.spotifyId ||
    draft.imagePath !== original.imagePath || draft.imageUrl !== original.imageUrl
  );

  useEffect(() => {
    if (artworkPreview) artworkDialog.current?.showModal();
  }, [artworkPreview]);

  const activeArtistId = draft && isArtist(draft) && draft.id ? draft.id : null;
  const linkedAlbums = linkedAlbumsState?.artistId === activeArtistId ? linkedAlbumsState.items : undefined;
  useEffect(() => {
    if (!activeArtistId) return;
    let cancelled = false;
    cmsRequest<{ albums?: LinkedAlbum[] }>(`/api/admin/artists/${activeArtistId}`, "GET")
      .then((res) => { if (!cancelled) setLinkedAlbumsState({ artistId: activeArtistId, items: res.albums ?? [] }); })
      .catch(() => { if (!cancelled) setLinkedAlbumsState({ artistId: activeArtistId, items: null }); });
    return () => { cancelled = true; };
  }, [activeArtistId, linkedAlbumsAttempt]);

  function select(item: Item | null) {
    if (item?.id !== activeArtistId) setLinkedAlbumsState(null);
    setOriginal(item);
    setDraft(item);
    setError("");
    setNotice("");
    if (item) requestAnimationFrame(() => document.getElementById("taxonomy-name")?.focus());
  }

  function lock(field: typeof artistProviderFields[number], label: string) {
    if (!draft || !isArtist(draft) || !draft.id) return undefined;
    const locked = draft.lockedFields[field] === true;
    return (
      <LockButton label={label.toLowerCase()} locked={locked} onToggle={() => {
        setDraft({ ...draft, lockedFields: mergeManualLocks(draft.lockedFields, [], { [field]: !locked }) });
      }} />
    );
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!draft || !original || disabled) return;
    setBusy(true);
    setError("");
    try {
      const payload = editedItem(draft, original);
      const result = await cmsRequest<{ artist?: Artist; genre?: Genre }>(
        draft.id ? `${endpoint}/${draft.id}` : endpoint,
        draft.id ? "PATCH" : "POST",
        draft.id ? payload : { ...payload, name: draft.name },
      );
      const item = isArtists ? result.artist! : result.genre!;
      setRows((current) => [...current.filter(({ id }) => id !== item.id), item]
        .sort((a, b) => a.name.localeCompare(b.name)));
      select(null);
      setNotice(`${item.name} saved.`);
    } catch (error) {
      setError(error instanceof Error ? error.message : `Couldn’t save ${kind}.`);
    } finally {
      setBusy(false);
    }
  }

  async function fetchArtwork(preview?: ArtworkPreview) {
    if (disabled || !draft?.id || !original || !isArtist(draft) || !isArtist(original)) return;
    setFetchingArtwork(true);
    setError("");
    setNotice("");
    try {
      const result = await cmsRequest<ArtworkResult>(`${endpoint}/${draft.id}/fetch-artwork`, "POST",
        preview ? { apply: true, imageUrl: preview.candidateUrl, revision: preview.revision } : { apply: false },
      );
      if ("preview" in result) {
        setArtworkPreview(result.preview);
        return;
      }
      const artwork = result.artist;
      setRows((current) => current.map((row) => row.id === draft.id ? { ...row, ...artwork } : row));
      setOriginal({ ...original, ...artwork });
      setDraft({ ...draft, ...artwork });
      artworkDialog.current?.close();
      setNotice("Spotify artwork saved.");
    } catch (error) {
      setError(error instanceof Error ? error.message : "Couldn’t fetch Spotify artwork.");
    } finally {
      setFetchingArtwork(false);
    }
  }

  async function remove() {
    if (!draft?.id || disabled || !window.confirm(`Delete ${draft.name} and remove it from all linked albums?`)) return;
    setBusy(true);
    setError("");
    try {
      await cmsRequest(`${endpoint}/${draft.id}`, "DELETE");
      setRows((current) => current.filter(({ id }) => id !== draft.id));
      select(null);
      setNotice(`${draft.name} deleted.`);
    } catch (error) {
      setError(error instanceof Error ? error.message : `Couldn’t delete ${kind}.`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section>
      <header className="mb-5 flex flex-wrap items-end justify-between gap-3">
        <h1 className="admin-display text-5xl leading-none">{heading}</h1>
        <Button type="button" className="min-h-11" disabled={disabled || draft !== null}
          onClick={() => select(isArtists ? blankArtist : blankGenre)}>
          <Plus aria-hidden />Add {kind}
        </Button>
      </header>
      {draft && (
        <form className="admin-editor-panel mb-5" onSubmit={save}>
          <fieldset className="min-w-0 space-y-3" disabled={disabled}>
            <h2 className="admin-display text-3xl">{draft.id ? `Edit ${kind}` : `Add ${kind}`}</h2>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field id="taxonomy-name" label="Name" lock={lock("name", "Name")}>
                <Input id="taxonomy-name" className="h-11" value={draft.name} required
                  onChange={(event) => setDraft({
                    ...draft, name: event.target.value,
                    ...(isArtist(draft) && { lockedFields: mergeManualLocks(draft.lockedFields, ["name"]) }),
                  })} />
              </Field>
              <Field id="taxonomy-slug" label="Slug">
                <Input id="taxonomy-slug" className="h-11" value={draft.slug} required={Boolean(draft.id)}
                  placeholder="Generated from name" onChange={(event) => setDraft({ ...draft, slug: event.target.value })} />
              </Field>
            </div>
            {isArtist(draft) ? (
              <>
                <ArtworkField
                  label="Artist image" path={draft.imagePath} url={draft.imageUrl} lock={lock("image", "Artist image")}
                  portrait uploading={uploading} onUploading={setUploading} onError={setError}
                  actions={draft.id && (
                    <>
                      <Button type="button" variant="outline" className="min-h-11"
                        disabled={Boolean(artworkNeedsSave)} onClick={() => void fetchArtwork()}>
                        <RefreshCw aria-hidden />{fetchingArtwork ? "Fetching artwork…" : "Fetch artwork"}
                      </Button>
                      {artworkNeedsSave && <p className="basis-full text-xs text-muted-foreground">
                        Save changes to fetch artwork.
                      </p>}
                    </>
                  )}
                  onChange={(imagePath, imageUrl) => setDraft({
                    ...draft, imagePath, imageUrl, lockedFields: mergeManualLocks(draft.lockedFields, ["image"]),
                  })}
                />
                <div className="grid gap-3 sm:grid-cols-2">
                  {([
                    ["spotifyId", "Spotify ID"], ["mbid", "MusicBrainz ID"], ["lastfmUrl", "Last.fm URL"],
                  ] as const).map(([field, label]) => (
                    <Field key={field} id={`artist-${field}`} label={label}
                      lock={field !== "spotifyId" ? lock(field, label) : undefined}>
                      <Input id={`artist-${field}`} className="h-11" value={draft[field] ?? ""}
                        onChange={(event) => setDraft({
                          ...draft, [field]: event.target.value || null,
                          lockedFields: mergeManualLocks(draft.lockedFields, [field]),
                        })} />
                    </Field>
                  ))}
                </div>
                {draft.id && (
                  <div className="space-y-2 border-t border-border pt-3">
                    <div className="flex items-baseline justify-between gap-2">
                      <h3 className="text-sm font-semibold">Albums</h3>
                      <span className="font-mono text-xs text-muted-foreground">
                        {linkedAlbums === undefined ? "Loading…" : linkedAlbums?.length}
                      </span>
                    </div>
                    {linkedAlbums === null ? (
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="text-xs text-destructive" role="alert">Couldn’t load linked albums.</p>
                        <Button type="button" variant="outline" size="sm" onClick={() => {
                          setLinkedAlbumsState(null);
                          setLinkedAlbumsAttempt((attempt) => attempt + 1);
                        }}>Retry</Button>
                      </div>
                    ) : linkedAlbums && linkedAlbums.length > 0 ? (
                      <ul className="max-h-64 divide-y divide-border overflow-y-auto rounded-lg border border-border bg-background">
                        {linkedAlbums.map((album) => (
                          <li key={album.id}>
                            <Link
                              href={`/admin/albums/${album.id}`}
                              className="flex items-center gap-3 px-3 py-2 text-sm hover:bg-muted"
                            >
                              <AdminArtwork url={mediaUrl(album.coverPath) ?? album.coverUrl} className="w-9 shrink-0" />
                              <div className="min-w-0 flex-1">
                                <div className="truncate font-medium">{album.title}</div>
                                <div className="text-xs text-muted-foreground">
                                  {albumStatusLabel[album.status] ?? album.status}
                                  {album.releaseYear ? ` · ${album.releaseYear}` : ""}
                                </div>
                              </div>
                              <ChevronRight size={15} className="shrink-0 text-muted-foreground" aria-hidden />
                            </Link>
                          </li>
                        ))}
                      </ul>
                    ) : linkedAlbums && (
                      <p className="text-xs text-muted-foreground">No albums linked to this artist yet.</p>
                    )}
                  </div>
                )}
              </>
            ) : (
              <Field id="genre-color" label="Color token" hint="Use a token name or a hex color.">
                <div className="flex items-center gap-2">
                  <ColorSwatch token={draft.colorToken} />
                  <Input id="genre-color" className="h-11" value={draft.colorToken ?? ""}
                    onChange={(event) => setDraft({ ...draft, colorToken: event.target.value || null })} />
                </div>
              </Field>
            )}
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
              {draft.id && <Button type="button" variant="ghost" className="min-h-11 text-destructive"
                onClick={() => void remove()}>Delete {kind}</Button>}
              <div className="ml-auto flex gap-2">
                <Button type="button" variant="outline" className="min-h-11" onClick={() => select(null)}>Cancel</Button>
                <Button type="submit" className="min-h-11">{busy ? "Saving…" : `Save ${kind}`}</Button>
              </div>
            </div>
          </fieldset>
          {error && !artworkPreview && <p role="alert" className="mt-3 text-destructive">{error}</p>}
        </form>
      )}
      {notice && <p role="status" className="mb-3 text-muted-foreground">{notice}</p>}
      <label htmlFor="taxonomy-search" className="sr-only">Search {heading.toLowerCase()}</label>
      <Input id="taxonomy-search" type="search" className="mb-3 h-11" placeholder={`Search ${heading.toLowerCase()}`}
        value={search} onChange={(event) => setSearch(event.target.value)} />
      {visible.length ? (
        <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
          {visible.map((row) => (
            <li key={row.id}>
              <button type="button" disabled={disabled || draft !== null}
                className="flex min-h-14 w-full items-center gap-3 px-3 py-2.5 text-left hover:bg-muted disabled:opacity-60"
                onClick={() => select(row)}>
                {isArtist(row) ? (
                  <AdminArtwork portrait url={mediaUrl(row.imagePath) ?? row.imageUrl} className="w-10" />
                ) : <ColorSwatch token={row.colorToken} />}
                <div className="min-w-0 flex-1">
                  <div className="break-words font-semibold">{row.name}</div>
                  {!isArtist(row) && row.colorToken && <div className="break-words font-mono text-xs text-muted-foreground">{row.colorToken}</div>}
                </div>
                {isArtist(row) && row.lockedFields.image && (
                  <span className="admin-cms-chip bg-[var(--admin-amber-bg)] text-[var(--admin-amber)]">
                    <LockKeyhole size={12} aria-hidden />Image locked
                  </span>
                )}
                <ChevronRight size={17} className="shrink-0 text-muted-foreground" aria-hidden />
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="rounded-lg border border-border bg-card p-5 text-muted-foreground">
          {search.trim() ? `No ${heading.toLowerCase()} match your search.` : `No ${heading.toLowerCase()} yet.`}
        </p>
      )}
      <dialog ref={artworkDialog} aria-labelledby="replace-artwork-title" className="admin-delete-dialog"
        onCancel={(event) => { if (fetchingArtwork) event.preventDefault(); }}
        onClose={() => setArtworkPreview(null)}>
        {artworkPreview && (
          <>
            <h2 id="replace-artwork-title" className="admin-display text-3xl">Replace current artwork?</h2>
            <div className="my-4 grid grid-cols-2 gap-3">
              <figure>
                <AdminArtwork portrait url={artworkPreview.currentUrl} alt="" className="w-full" />
                <figcaption className="mt-1 text-sm text-muted-foreground">Current</figcaption>
              </figure>
              <figure>
                <AdminArtwork portrait url={artworkPreview.candidateUrl} alt="" className="w-full" />
                <figcaption className="mt-1 text-sm text-muted-foreground">From Spotify</figcaption>
              </figure>
            </div>
            {error && <p role="alert" className="mb-3 text-destructive">{error}</p>}
            <div className="flex flex-wrap justify-end gap-2">
              <Button type="button" variant="outline" className="min-h-11" autoFocus disabled={fetchingArtwork}
                onClick={() => artworkDialog.current?.close()}>Cancel</Button>
              <Button type="button" className="min-h-11" disabled={fetchingArtwork}
                onClick={() => void fetchArtwork(artworkPreview)}>
                {fetchingArtwork ? "Replacing…" : "Replace artwork"}
              </Button>
            </div>
          </>
        )}
      </dialog>
    </section>
  );
}

function ColorSwatch({ token }: { token: string | null }) {
  const color = token && /^#(?:[a-f0-9]{3}|[a-f0-9]{4}|[a-f0-9]{6}|[a-f0-9]{8})$/i.test(token) ? token : undefined;
  return <span aria-hidden className="size-6 shrink-0 rounded-full border border-border bg-muted"
    style={{ backgroundColor: color }} />;
}
