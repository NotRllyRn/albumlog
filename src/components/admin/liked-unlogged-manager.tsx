"use client";

import { ArrowRight, RefreshCw } from "lucide-react";
import Link from "next/link";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";

import { AdminArtwork } from "@/components/admin/admin-artwork";
import { cmsRequest, Field } from "@/components/admin/cms-controls";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { LikedUnloggedItem, LikedUnloggedReport } from "@/lib/liked-unlogged";
import { mediaUrl } from "@/lib/media-path";

const endpoint = "/api/admin/liked-unlogged";
const dateFormat = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeZone: "UTC" });
const syncDateFormat = new Intl.DateTimeFormat("en", {
  month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", timeZone: "UTC", timeZoneName: "short",
});
const selectClass = "w-full min-w-0 rounded-md border border-input bg-background px-3 py-2 text-sm min-h-11";
const linkClass = "text-primary underline-offset-4 hover:underline focus-visible:underline";
const filters = [
  { value: "albums", label: "All albums" },
  { value: "queued", label: "Queued only" },
  { value: "three", label: "3+ liked tracks" },
  { value: "duplicates", label: "Has potential duplicate" },
  { value: "all", label: "All incl. singles" },
] as const;
type Filter = (typeof filters)[number]["value"];
type Published = { album: { title: string; slug: string }; report: LikedUnloggedReport };

function matchesFilter(item: LikedUnloggedItem, filter: Filter) {
  switch (filter) {
    case "albums": return item.albumType === "album" || item.inCatalogAlbum !== null;
    case "queued": return item.inCatalogAlbum !== null;
    case "three": return item.likedTracks.length >= 3;
    case "duplicates": return item.potentialDuplicates.length > 0;
    case "all": return true;
  }
}

function getCover(item: LikedUnloggedItem) {
  return mediaUrl(item.inCatalogAlbum?.coverPath) ?? item.inCatalogAlbum?.coverUrl ?? item.coverUrl;
}

function LikedTracks({ item, expanded = false }: { item: LikedUnloggedItem; expanded?: boolean }) {
  return (
    <details open={expanded} className="min-w-0">
      <summary className="min-h-11 content-center font-medium">Liked tracks ({item.likedTracks.length})</summary>
      <ul className="mb-2 grid gap-2 text-sm text-muted-foreground">
        {item.dateSuggestions.map(({ date, trackTitles }) => (
          <li key={date} className="grid gap-0.5 sm:grid-cols-[6.5rem_minmax(0,1fr)] sm:gap-2">
            <time dateTime={date} className="text-xs leading-5 tabular-nums">{dateFormat.format(new Date(date))}</time>
            <span className="wrap-anywhere">{trackTitles.join(", ")}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}

function ArtistReleases({ items }: { items: LikedUnloggedItem["artistListenedAlbums"] }) {
  if (!items.length) return <p className="py-1 text-sm text-muted-foreground">No logged releases for this artist</p>;
  return (
    <ul className="grid max-h-64 gap-1 overflow-y-auto">
      {items.map((release) => (
        <li key={release.id}>
          <Link href={`/admin/albums/${release.id}`} className="flex min-h-11 items-center gap-2 rounded-md p-1.5 hover:bg-muted">
            <AdminArtwork url={mediaUrl(release.coverPath) ?? release.coverUrl} className="w-9" />
            <span className="min-w-0 flex-1 wrap-anywhere">
              <span className="block font-medium">{release.title}</span>
              <span className="text-xs text-muted-foreground">
                {[release.releaseYear, release.isPotentialDuplicate ? "Possible duplicate" : null].filter(Boolean).join(" · ")}
              </span>
            </span>
            {release.rating !== null && <span className="shrink-0 pr-1 text-sm tabular-nums">{release.rating}/100</span>}
          </Link>
        </li>
      ))}
    </ul>
  );
}

function DuplicateNotice({ item, inDialog = false }: { item: LikedUnloggedItem; inDialog?: boolean }) {
  if (!item.potentialDuplicates.length) return null;
  return (
    <div className="grid gap-1 border-l-2 border-[var(--admin-amber)] pl-3 text-sm">
      <p className="wrap-anywhere">
        <span className="font-medium text-[var(--admin-amber)]">Possible duplicate</span>{" "}
        {item.potentialDuplicates.map((release, index) => (
          <span key={release.id}>
            {index > 0 && ", "}
            <Link href={`/admin/albums/${release.id}`} className={linkClass}>{release.title}</Link>
          </span>
        ))}
      </p>
      <Link href="/admin/duplicates" className={`inline-flex min-h-11 w-fit items-center gap-1 font-medium ${linkClass}`}>
        {inDialog ? "Handle duplicate in Duplicates" : "Review in Duplicates"} <ArrowRight size={14} aria-hidden />
      </Link>
    </div>
  );
}

function LikedAlbumRow({
  item, dismissed, busy, onPublish, onDismiss,
}: {
  item: LikedUnloggedItem;
  dismissed: boolean;
  busy: boolean;
  onPublish: () => void;
  onDismiss: () => void;
}) {
  const headingId = useId();
  const likedCount = item.likedTracks.length;
  const latest = item.dateSuggestions[0];

  return (
    <article aria-labelledby={headingId} className="grid grid-cols-[4rem_minmax(0,1fr)] items-start gap-x-3 gap-y-2 border-b border-border py-4 sm:grid-cols-[6rem_minmax(0,1fr)_auto] sm:gap-x-4 sm:py-5">
      <AdminArtwork url={getCover(item)} className="w-full" />
      <div className="min-w-0">
        <h2 id={headingId} className="wrap-anywhere text-lg leading-snug font-medium">{item.title}</h2>
        <p className="wrap-anywhere text-muted-foreground">
          {[item.artistNames.join(", "), item.releaseDate?.slice(0, 4)].filter(Boolean).join(" · ")}
        </p>
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
          {item.inCatalogAlbum ? (
            <Link href={`/admin/albums/${item.inCatalogAlbum.id}`} className={`rounded-sm bg-muted px-2 py-1 ${linkClass}`}>Queued</Link>
          ) : <span className="rounded-sm bg-muted px-2 py-1 text-muted-foreground">Not in catalog</span>}
          <span className="tabular-nums">{likedCount}{item.totalTracks ? ` / ${item.totalTracks}` : ""} liked</span>
        </div>
      </div>
      <div className="col-span-2 flex flex-wrap items-start gap-2 sm:col-span-1 sm:col-start-3 sm:row-start-1 sm:justify-end">
        {!dismissed && <Button type="button" className="min-h-11" disabled={busy} onClick={onPublish}>Publish to site</Button>}
        <Button type="button" variant="ghost" className="min-h-11" disabled={busy} onClick={onDismiss}>
          {dismissed ? "Restore" : "Dismiss"}
        </Button>
      </div>
      <div className="col-span-2 space-y-1 sm:col-start-2">
        <DuplicateNotice item={item} />
        {latest && (
          <p className="truncate text-sm text-muted-foreground">
            <time dateTime={latest.date}>{dateFormat.format(new Date(latest.date))}</time>{" · "}{latest.trackTitles.join(", ")}
          </p>
        )}
        <LikedTracks item={item} />
        <details>
          <summary className="min-h-11 content-center font-medium">Listened by this artist ({item.artistListenedAlbums.length})</summary>
          <ArtistReleases items={item.artistListenedAlbums} />
        </details>
      </div>
    </article>
  );
}

function PublishDialog({
  item, onClose, onPublished,
}: {
  item: LikedUnloggedItem;
  onClose: () => void;
  onPublished: (data: Published) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const id = useId();
  const [date, setDate] = useState(item.dateSuggestions[0]?.date ?? "today");
  const [customDate, setCustomDate] = useState("");
  const [status, setStatus] = useState<"pending_review" | "reviewed">("pending_review");
  const [rating, setRating] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const selectedDate = item.dateSuggestions.find((option) => option.date === date);
  const artist = item.artistNames.join(", ");

  useEffect(() => {
    const element = dialog.current;
    if (!element || element.open) return;
    element.showModal();
    element.querySelector("h2")?.focus();
  }, []);

  async function publish(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const result = await cmsRequest<Published>(`${endpoint}/publish`, "POST", {
        spotifyId: item.spotifyId,
        listenedAt: date === "today" ? new Date().toISOString() : date === "custom" ? customDate : selectedDate?.isoTimestamp,
        status,
        rating: status === "reviewed" && rating !== "" ? Number(rating) : undefined,
      });
      onPublished(result);
      dialog.current?.close();
    } catch (error) {
      setError(error instanceof Error ? error.message : "Couldn’t publish the album.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      aria-labelledby={`${id}-heading`}
      className="fixed inset-0 m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-3xl overflow-y-auto rounded-lg border border-border bg-card p-4 text-foreground backdrop:bg-black/65 sm:p-6"
      onClose={onClose}
      onCancel={(event) => { if (busy) event.preventDefault(); }}
    >
      <h2 id={`${id}-heading`} tabIndex={-1} className="admin-display text-3xl">Publish album</h2>
      <div className="mt-4 grid grid-cols-[5rem_minmax(0,1fr)] items-center gap-3 sm:grid-cols-[6rem_minmax(0,1fr)]">
        <AdminArtwork url={getCover(item)} className="w-full" />
        <div className="min-w-0">
          <p className="wrap-anywhere text-xl leading-tight font-medium">{item.title}</p>
          {artist && <p className="mt-1 wrap-anywhere text-muted-foreground">{artist}</p>}
          {item.releaseDate && <p className="mt-1 text-sm text-muted-foreground">Released {item.releaseDate}</p>}
        </div>
      </div>
      <div className="mt-4 grid gap-4 border-t border-border pt-4 sm:grid-cols-2 sm:gap-6">
        <div className="min-w-0 space-y-3">
          <LikedTracks item={item} expanded />
          <div className="border-t border-border pt-3">
            <h3 className="mb-2 wrap-anywhere font-medium">
              {artist ? `All currently listened-to releases by ${artist}` : "All currently listened-to releases by this artist"}
            </h3>
            <ArtistReleases items={item.artistListenedAlbums} />
          </div>
          <DuplicateNotice item={item} inDialog />
        </div>

        <form onSubmit={(event) => void publish(event)} className="grid min-w-0 content-start gap-3">
          <fieldset className="grid min-w-0 gap-3" disabled={busy}>
            <Field id={`${id}-date`} label="Listened-to date">
              <select id={`${id}-date`} value={date} onChange={(event) => setDate(event.target.value)} className={selectClass}>
                {item.dateSuggestions.map(({ date, trackCount }) => (
                  <option key={date} value={date}>
                    {dateFormat.format(new Date(date))} ({trackCount} liked {trackCount === 1 ? "track" : "tracks"})
                  </option>
                ))}
                <option value="today">Today</option>
                <option value="custom">Custom date</option>
              </select>
              {selectedDate && (
                <p aria-live="polite" className="mt-2 wrap-anywhere text-sm text-muted-foreground">{selectedDate.trackTitles.join(", ")}</p>
              )}
            </Field>
            {date === "custom" && (
              <Field id={`${id}-custom`} label="Custom date">
                <Input id={`${id}-custom`} type="date" required value={customDate} className="h-11"
                  onChange={(event) => setCustomDate(event.target.value)} />
              </Field>
            )}
            <Field id={`${id}-status`} label="Status">
              <select id={`${id}-status`} value={status} className={selectClass}
                onChange={(event) => setStatus(event.target.value === "reviewed" ? "reviewed" : "pending_review")}>
                <option value="pending_review">Pending review</option>
                <option value="reviewed">Reviewed</option>
              </select>
            </Field>
            {status === "reviewed" && (
              <Field id={`${id}-rating`} label="Rating (optional, 0–100)">
                <Input id={`${id}-rating`} type="number" min={0} max={100} step={1} value={rating} className="h-11"
                  onChange={(event) => setRating(event.target.value)} />
              </Field>
            )}
          </fieldset>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <div className="mt-2 flex flex-wrap justify-end gap-2">
            <Button type="button" variant="outline" className="min-h-11" disabled={busy} onClick={() => dialog.current?.close()}>
              Cancel
            </Button>
            <Button type="submit" className="min-h-11" disabled={busy}>{busy ? "Publishing…" : "Publish album"}</Button>
          </div>
        </form>
      </div>
    </dialog>
  );
}

export function LikedUnloggedManager({ initialReport }: { initialReport: LikedUnloggedReport }) {
  const [report, setReport] = useState(initialReport);
  const [tab, setTab] = useState<"items" | "dismissed">("items");
  const [filter, setFilter] = useState<Filter>("albums");
  const [selected, setSelected] = useState<LikedUnloggedItem | null>(null);
  const [operation, setOperation] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [published, setPublished] = useState<Published["album"] | null>(null);
  const filterId = useId();
  const visible = report[tab].filter((item) => matchesFilter(item, filter));
  const metrics = [
    { label: "Unlogged", value: report.summary.total },
    { label: "Queued with likes", value: report.summary.queued },
    { label: "Possible duplicates", value: report.summary.potentialDuplicates },
  ];

  async function run(action: string, update: () => Promise<LikedUnloggedReport>) {
    if (operation) return;
    setOperation(action);
    setError("");
    setNote("");
    setPublished(null);
    try {
      setReport(await update());
    } catch (error) {
      setError(error instanceof Error ? error.message : "Couldn’t update Liked unlogged.");
    } finally {
      setOperation(null);
    }
  }

  function scan() {
    void run("scan", async () => {
      const result = await cmsRequest<LikedUnloggedReport & { skipped: boolean }>(`${endpoint}/sync`, "POST");
      setNote(result.skipped ? "A Spotify scan is already running." : "Spotify scan complete.");
      return result;
    });
  }

  return (
    <section className="pb-6">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="admin-display text-4xl sm:text-5xl">Liked unlogged</h1>
        <Button type="button" variant="outline" className="min-h-11" onClick={scan} disabled={operation !== null}>
          <RefreshCw aria-hidden className={operation === "scan" ? "motion-safe:animate-spin" : undefined} />
          {operation === "scan" ? "Scanning Liked Songs…" : "Scan Liked Songs"}
        </Button>
      </header>
      <dl className="mt-5 grid grid-cols-2 gap-4 border-y border-border px-1 py-4 sm:grid-cols-4">
        {metrics.map(({ label, value }) => (
          <div key={label}>
            <dt className="text-sm text-muted-foreground">{label}</dt>
            <dd className="text-xl tabular-nums">{value}</dd>
          </div>
        ))}
        <div>
          <dt className="text-sm text-muted-foreground">Last Spotify sync</dt>
          <dd className="mt-0.5">
            {report.lastSyncAt ? (
              <time dateTime={report.lastSyncAt}>{syncDateFormat.format(new Date(report.lastSyncAt))}</time>
            ) : "Never"}
          </dd>
        </div>
      </dl>
      <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-2" role="group" aria-label="Review queue">
          <Button type="button" variant={tab === "items" ? "secondary" : "ghost"} className="min-h-11"
            aria-pressed={tab === "items"} onClick={() => setTab("items")}>
            Unlogged ({report.summary.total})
          </Button>
          <Button type="button" variant={tab === "dismissed" ? "secondary" : "ghost"} className="min-h-11"
            aria-pressed={tab === "dismissed"} onClick={() => setTab("dismissed")}>
            Dismissed ({report.summary.dismissed})
          </Button>
        </div>
        <div>
          <label htmlFor={filterId} className="sr-only">Filter liked releases</label>
          <select id={filterId} className={selectClass} value={filter} onChange={(event) => setFilter(event.target.value as Filter)}>
            {filters.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
          </select>
        </div>
      </div>
      {error && <p role="alert" className="mt-2 text-destructive">{error}</p>}
      {note && <p role="status" className="mt-2 text-muted-foreground">{note}</p>}
      {published && (
        <p role="status" className="mt-2">
          Published <Link className={linkClass} href={`/albums/${published.slug}`}>{published.title}</Link>.
        </p>
      )}
      {visible.length ? (
        <div>
          {visible.map((item) => (
            <LikedAlbumRow key={item.spotifyId} item={item} dismissed={tab === "dismissed"} busy={operation !== null}
              onPublish={() => setSelected(item)}
              onDismiss={() => void run(item.spotifyId, () => cmsRequest<LikedUnloggedReport>(`${endpoint}/dismiss`, "POST", {
                spotifyId: item.spotifyId, dismissed: tab !== "dismissed",
              }))} />
          ))}
        </div>
      ) : (
        <p className="border-b border-border py-6 text-muted-foreground">
          {report.lastSyncAt ? "No releases in this view." : "Scan Liked Songs to find releases to review."}
        </p>
      )}
      {selected && (
        <PublishDialog item={selected} onClose={() => setSelected(null)} onPublished={({ album, report }) => {
          setReport(report);
          setError("");
          setNote("");
          setPublished(album);
        }} />
      )}
    </section>
  );
}
