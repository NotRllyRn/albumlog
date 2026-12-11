"use client";

import { ArrowRight, ChevronRight, RefreshCw, X } from "lucide-react";
import Link from "next/link";
import { useEffect, useId, useRef, useState, useSyncExternalStore, type FormEvent } from "react";

import { AdminArtwork } from "@/components/admin/admin-artwork";
import { cmsRequest, Field } from "@/components/admin/cms-controls";
import { filters, likedAnchorView, matchesFilter, type Filter, type LikedView } from "@/components/admin/liked-unlogged-view";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { LikedUnloggedItem, LikedUnloggedReport } from "@/lib/liked-unlogged";
import { mediaUrl } from "@/lib/media-path";

const endpoint = "/api/admin/liked-unlogged";
const dateFormat = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeZone: "UTC" });
const longDateFormat = new Intl.DateTimeFormat("en", { weekday: "short", month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const syncDateFormat = new Intl.DateTimeFormat("en", {
  month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", timeZone: "UTC", timeZoneName: "short",
});
const selectClass = "w-full min-w-0 rounded-md border border-input bg-background px-3 py-2 text-sm min-h-11";
const linkClass = "text-primary underline-offset-2 hover:underline focus-visible:underline";
type Published = { album: { title: string; slug: string }; report: LikedUnloggedReport };

function subscribeToHash(callback: () => void) {
  window.addEventListener("hashchange", callback);
  return () => window.removeEventListener("hashchange", callback);
}

const getHash = () => window.location.hash;
const getServerHash = () => "";

function getCover(item: LikedUnloggedItem) {
  return mediaUrl(item.inCatalogAlbum?.coverPath) ?? item.inCatalogAlbum?.coverUrl ?? item.coverUrl;
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

function CatalogState({ item }: { item: LikedUnloggedItem }) {
  if (item.catalogConflict) {
    return (
      <span className="flex flex-wrap items-center gap-2">
        <span className="admin-cms-chip bg-[var(--admin-amber-bg)] text-[var(--admin-amber)]">Review queued matches</span>
        {item.conflictingQueuedAlbums.map(({ id, slug }) => (
          <Link key={id} href={`/admin/albums/${id}`} className="underline underline-offset-2">{slug}</Link>
        ))}
      </span>
    );
  }
  return item.inCatalogAlbum ? (
    <Link href={`/admin/albums/${item.inCatalogAlbum.id}`}
      className="admin-cms-chip bg-[var(--admin-amber-bg)] text-[var(--admin-amber)] underline-offset-2 hover:underline">
      {item.inCatalogAlbum.hidden ? "Queued and hidden · Unhide to publish" : "Queued in Listen-to"}
    </Link>
  ) : <span className="admin-cms-chip bg-muted text-muted-foreground">New to catalog</span>;
}

function LikedTracks({ item }: { item: LikedUnloggedItem }) {
  return (
    <details className="group min-w-0">
      <summary className="inline-flex min-h-10 items-center gap-1 text-sm font-medium">
        <ChevronRight aria-hidden className="size-4 text-muted-foreground transition-transform group-open:rotate-90" />
        Liked tracks <span className="font-normal tabular-nums text-muted-foreground">({item.likedTracks.length})</span>
      </summary>
      <ul className="mb-2 grid gap-2 ps-5 text-sm text-muted-foreground">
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
  if (!items.length) return <p className="py-1 text-sm text-muted-foreground">Nothing logged by this artist yet</p>;
  return (
    <ul className="grid max-h-72 gap-0.5 overflow-y-auto">
      {items.map((release) => (
        <li key={release.id}>
          <Link href={`/admin/albums/${release.id}`}
            className="grid min-h-12 grid-cols-[2.5rem_minmax(0,1fr)_auto] items-center gap-3 rounded-md px-1.5 py-1 transition-colors hover:bg-muted">
            <AdminArtwork url={mediaUrl(release.coverPath) ?? release.coverUrl} className="w-10 rounded" />
            <span className="min-w-0">
              <span className="block wrap-anywhere font-medium leading-snug">{release.title}</span>
              <span className="text-xs text-muted-foreground tabular-nums">
                {release.releaseYear ?? "Year unknown"}
                {release.isPotentialDuplicate && <span className="text-[var(--admin-amber)]"> · Possible duplicate</span>}
              </span>
            </span>
            <span className="text-sm tabular-nums">
              {release.rating === null ? <span className="text-xs text-muted-foreground">Unrated</span>
                : <><span className="font-semibold">{release.rating}</span><span className="text-muted-foreground">/100</span></>}
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}

function DuplicateNotice({ item, canReview = true }: { item: LikedUnloggedItem; canReview?: boolean }) {
  if (!item.potentialDuplicates.length) return null;
  const editionConflict = item.potentialDuplicates.every((release) => release.editionConflict);
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-lg bg-[var(--admin-amber-bg)] px-3 py-2 text-sm">
      <p className="min-w-0 wrap-anywhere">
        <span className="font-medium text-[var(--admin-amber)]">{editionConflict ? "Track count or year differs from" : "Possible duplicate of"}</span>{" "}
        {item.potentialDuplicates.map((release, index) => (
          <span key={release.id}>
            {index > 0 && ", "}
            <Link href={`/admin/albums/${release.id}`} className="underline underline-offset-2">{release.title}</Link>
            {release.editionConflict && ` (${[release.releaseYear, release.totalTracks ? plural(release.totalTracks, "track") : null].filter(Boolean).join(" · ")})`}
          </span>
        ))}
      </p>
      {canReview && <Link href={`/admin/duplicates#liked-match-${item.spotifyId}`}
        className="inline-flex min-h-9 shrink-0 items-center gap-1 rounded-md px-2 font-medium text-[var(--admin-amber)] transition-colors hover:bg-black/5">
        Compare editions <ArrowRight className="size-4" aria-hidden />
      </Link>}
    </div>
  );
}

function LikedAlbumRow({
  item, dismissed, busy, highlighted, onPublish, onDismiss, onUnlike, onSaveToSpotify,
}: {
  item: LikedUnloggedItem;
  dismissed: boolean;
  busy: boolean;
  highlighted: boolean;
  onPublish: () => void;
  onDismiss: () => void;
  onUnlike: () => void;
  onSaveToSpotify: () => void;
}) {
  const headingId = useId();
  const [confirmUnlike, setConfirmUnlike] = useState(false);
  const likedCount = item.likedTracks.length;
  const removableCount = item.likedTracks.filter((track) => Boolean(track.spotifyId)).length;
  const days = item.dateSuggestions.length;
  const meta = [item.artistNames.join(", "), item.releaseDate?.slice(0, 4)].filter(Boolean).join(" · ");

  return (
    <article id={`liked-${item.spotifyId}`} aria-labelledby={headingId} tabIndex={-1} data-highlighted={highlighted || undefined}
      className="grid scroll-mt-24 grid-cols-[4.5rem_minmax(0,1fr)] items-start gap-x-4 gap-y-3 border-b border-border py-5 data-highlighted:bg-accent/40 sm:grid-cols-[7rem_minmax(0,1fr)_auto] sm:gap-x-5">
      <AdminArtwork url={getCover(item)} className="w-full shadow-sm sm:row-span-2" />
      <div className="min-w-0">
        <h2 id={headingId} className="wrap-anywhere text-lg leading-snug font-medium">{item.title}</h2>
        {meta && <p className="wrap-anywhere text-muted-foreground">{meta}</p>}
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
          <CatalogState item={item} />
          <span className="tabular-nums text-muted-foreground">
            {likedCount}{item.totalTracks ? ` of ${item.totalTracks}` : ""} tracks liked
            {days > 1 && ` over ${days} days`}
          </span>
        </div>
      </div>
      <div className="col-span-2 flex flex-wrap items-start gap-2 sm:col-span-1 sm:col-start-3 sm:row-start-1 sm:justify-end">
        {!dismissed && <Button type="button" className="h-10"
          disabled={busy || item.catalogConflict || item.inCatalogAlbum?.hidden} onClick={onPublish}>Publish to site</Button>}
        {!dismissed && !item.inCatalogAlbum && !item.catalogConflict && (
          <Button type="button" variant="outline" className="h-10" disabled={busy} onClick={onSaveToSpotify}>
            Save to Spotify
          </Button>
        )}
        {removableCount > 0 && (
          confirmUnlike ? (
            <>
              <Button type="button" variant="destructive" className="h-10" disabled={busy}
                onClick={() => { setConfirmUnlike(false); onUnlike(); }}>
                Confirm unlike ({removableCount})
              </Button>
              <Button type="button" variant="ghost" className="h-10 text-muted-foreground" disabled={busy}
                onClick={() => setConfirmUnlike(false)}>
                Cancel
              </Button>
            </>
          ) : (
            <Button type="button" variant="outline" className="h-10 hover:border-destructive/40 hover:text-destructive"
              disabled={busy} onClick={() => setConfirmUnlike(true)}>
              Remove liked {removableCount === 1 ? "song" : "songs"}
            </Button>
          )
        )}
        <Button type="button" variant="ghost" className="h-10 text-muted-foreground" disabled={busy} onClick={onDismiss}>
          {dismissed ? "Restore" : "Dismiss"}
        </Button>
      </div>
      <div className="col-span-2 min-w-0 space-y-2 sm:col-start-2 sm:col-end-4">
        <DuplicateNotice item={item} canReview={!dismissed} />
        <div className="flex flex-wrap gap-x-6">
          <LikedTracks item={item} />
          <details className="group min-w-0 basis-full">
            <summary className="inline-flex min-h-10 items-center gap-1 text-sm font-medium">
              <ChevronRight aria-hidden className="size-4 text-muted-foreground transition-transform group-open:rotate-90" />
              Logged by this artist <span className="font-normal tabular-nums text-muted-foreground">({item.artistListenedAlbums.length})</span>
            </summary>
            <div className="max-w-xl ps-4"><ArtistReleases items={item.artistListenedAlbums} /></div>
          </details>
        </div>
      </div>
    </article>
  );
}

const optionClass = "flex min-w-0 cursor-pointer gap-3 rounded-lg border border-border px-3 py-2.5 transition-colors hover:bg-muted/60 has-checked:border-primary has-checked:bg-accent/50 has-focus-visible:ring-2 has-focus-visible:ring-ring";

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
        expectedCatalogId: item.inCatalogAlbum?.id ?? null,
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
      className="fixed inset-0 m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-4xl overflow-y-auto overflow-x-hidden rounded-xl border border-border bg-card p-0 text-foreground backdrop:bg-black/65"
      onClose={onClose}
      onCancel={(event) => { if (busy) event.preventDefault(); }}
    >
      <div className="flex items-start gap-4 border-b border-border p-4 sm:gap-5 sm:p-6">
        <AdminArtwork url={getCover(item)} className="w-20 shadow-sm sm:w-28" />
        <div className="min-w-0 flex-1">
          <h2 id={`${id}-heading`} tabIndex={-1} className="text-sm text-muted-foreground">Publish to site</h2>
          <p className="admin-display mt-1 wrap-anywhere text-2xl leading-tight sm:text-3xl">{item.title}</p>
          <p className="mt-1 wrap-anywhere text-muted-foreground">
            {[artist, item.releaseDate?.slice(0, 4)].filter(Boolean).join(" · ")}
          </p>
          <div className="mt-2"><CatalogState item={item} /></div>
        </div>
        <button type="button" className="-m-1 grid size-10 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-muted"
          disabled={busy} onClick={() => dialog.current?.close()}>
          <X aria-hidden className="size-5" /><span className="sr-only">Close</span>
        </button>
      </div>

      <div className="grid gap-6 p-4 sm:p-6 md:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)] md:gap-8">
        <form id={`${id}-form`} onSubmit={(event) => void publish(event)} className="grid min-w-0 content-start gap-5">
          <fieldset className="grid min-w-0 gap-2" disabled={busy}>
            <legend className="mb-2 font-medium">Listened-to date</legend>
            {item.dateSuggestions.map((option) => (
              <label key={option.date} className={optionClass}>
                <input type="radio" name={`${id}-date`} value={option.date} checked={date === option.date}
                  onChange={() => setDate(option.date)} className="mt-1 size-4 shrink-0 accent-primary" />
                <span className="min-w-0">
                  <span className="flex flex-wrap items-baseline gap-x-2">
                    <time dateTime={option.date} className="font-medium tabular-nums">{longDateFormat.format(new Date(option.date))}</time>
                    <span className="text-xs text-muted-foreground tabular-nums">{plural(option.trackCount, "song")} liked</span>
                  </span>
                  <span className="mt-0.5 line-clamp-2 block wrap-anywhere text-sm text-muted-foreground">{option.trackTitles.join(", ")}</span>
                </span>
              </label>
            ))}
            <div className="grid gap-2 sm:grid-cols-2">
              <label className={optionClass}>
                <input type="radio" name={`${id}-date`} value="today" checked={date === "today"}
                  onChange={() => setDate("today")} className="mt-1 size-4 shrink-0 accent-primary" />
                <span className="font-medium">Today</span>
              </label>
              <label className={optionClass}>
                <input type="radio" name={`${id}-date`} value="custom" checked={date === "custom"}
                  onChange={() => setDate("custom")} className="mt-1 size-4 shrink-0 accent-primary" />
                <span className="font-medium">Custom date</span>
              </label>
            </div>
            {date === "custom" && (
              <Field id={`${id}-custom`} label="Custom date">
                <Input id={`${id}-custom`} type="date" required value={customDate} className="h-11"
                  onChange={(event) => setCustomDate(event.target.value)} />
              </Field>
            )}
          </fieldset>
          <fieldset className="grid min-w-0 gap-3 sm:grid-cols-2" disabled={busy}>
            <legend className="sr-only">Review</legend>
            <Field id={`${id}-status`} label="Status">
              <select id={`${id}-status`} value={status} className={selectClass}
                onChange={(event) => setStatus(event.target.value === "reviewed" ? "reviewed" : "pending_review")}>
                <option value="pending_review">Pending review</option>
                <option value="reviewed">Reviewed</option>
              </select>
            </Field>
            {status === "reviewed" && (
              <Field id={`${id}-rating`} label="Rating (0–100)">
                <Input id={`${id}-rating`} type="number" min={0} max={100} step={1} value={rating} className="h-11"
                  placeholder="Optional" onChange={(event) => setRating(event.target.value)} />
              </Field>
            )}
          </fieldset>
        </form>

        <aside className="min-w-0 space-y-4 md:border-l md:border-border md:pl-8">
          <DuplicateNotice item={item} />
          <div>
            <h3 className="mb-2 wrap-anywhere font-medium">
              All currently listened-to releases by {artist || "this artist"}
              <span className="font-normal tabular-nums text-muted-foreground"> ({item.artistListenedAlbums.length})</span>
            </h3>
            <ArtistReleases items={item.artistListenedAlbums} />
          </div>
        </aside>
      </div>

      <div className="sticky bottom-0 flex flex-wrap items-center justify-end gap-2 border-t border-border bg-card px-4 py-3 sm:px-6">
        {error && <p role="alert" className="me-auto min-w-0 wrap-anywhere text-sm text-destructive">{error}</p>}
        <Button type="button" variant="outline" className="h-10" disabled={busy} onClick={() => dialog.current?.close()}>Cancel</Button>
        <Button type="submit" form={`${id}-form`} className="h-10" disabled={busy}>{busy ? "Publishing…" : "Publish album"}</Button>
      </div>
    </dialog>
  );
}

export function LikedUnloggedManager({ initialReport }: { initialReport: LikedUnloggedReport }) {
  const [prevInitial, setPrevInitial] = useState(initialReport);
  const [report, setReport] = useState(initialReport);
  if (initialReport !== prevInitial) {
    setPrevInitial(initialReport);
    setReport(initialReport);
  }
  const hash = useSyncExternalStore(subscribeToHash, getHash, getServerHash);
  const [override, setOverride] = useState<(LikedView & { hash: string }) | null>(null);
  const anchorView = likedAnchorView(report, hash);
  const { tab, filter } = override?.hash === hash ? override : anchorView;
  const [selected, setSelected] = useState<LikedUnloggedItem | null>(null);
  const [operation, setOperation] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [published, setPublished] = useState<Published["album"] | null>(null);
  const filterId = useId();
  const visible = report[tab].filter((item) => matchesFilter(item, filter));
  const anchorId = visible.some(({ spotifyId }) => anchorView.anchorId === `liked-${spotifyId}`) ? anchorView.anchorId : null;
  const metrics = [
    { label: "Unlogged", value: report.summary.total },
    { label: "Queued with likes", value: report.summary.queued },
    { label: "Possible duplicates", value: report.summary.potentialDuplicates },
  ];

  useEffect(() => {
    if (!anchorId) return;
    const row = document.getElementById(anchorId);
    row?.scrollIntoView({ block: "start" });
    row?.focus({ preventScroll: true });
  }, [anchorId]);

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
    <section className="max-w-[60rem] pb-6">
      <header className="flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
        <div className="min-w-0">
          <h1 className="admin-display text-5xl leading-none sm:text-6xl">Liked unlogged</h1>
          <p className="mt-2 text-muted-foreground">Releases from your Liked Songs that aren’t logged on the site yet</p>
        </div>
        <Button type="button" variant="outline" className="h-10" onClick={scan} disabled={operation !== null}>
          <RefreshCw aria-hidden className={operation === "scan" ? "motion-safe:animate-spin" : undefined} />
          {operation === "scan" ? "Scanning Liked Songs…" : "Scan Liked Songs"}
        </Button>
      </header>
      <dl className="mt-6 grid grid-cols-2 gap-x-6 gap-y-4 border-y border-border py-4 sm:grid-cols-4">
        {metrics.map(({ label, value }) => (
          <div key={label} className="min-w-0">
            <dt className="text-sm text-muted-foreground">{label}</dt>
            <dd className="text-2xl tabular-nums">{value}</dd>
          </div>
        ))}
        <div className="min-w-0">
          <dt className="text-sm text-muted-foreground">Last Spotify sync</dt>
          <dd className="mt-1 wrap-anywhere">
            {report.lastSyncAt ? (
              <time dateTime={report.lastSyncAt}>{syncDateFormat.format(new Date(report.lastSyncAt))}</time>
            ) : "Never"}
          </dd>
        </div>
      </dl>
      <div className="mt-4 flex flex-wrap items-end justify-between gap-3 border-b border-border">
        <div className="flex gap-2" role="group" aria-label="Review queue">
          {([["items", "To review", report.summary.total], ["dismissed", "Dismissed", report.summary.dismissed]] as const).map(([value, label, count]) => (
            <button key={value} type="button" aria-pressed={tab === value} onClick={() => setOverride({ hash, tab: value, filter })}
              className="-mb-px min-h-11 border-b-2 border-transparent px-3 font-medium text-muted-foreground transition-colors hover:text-foreground aria-pressed:border-primary aria-pressed:text-foreground">
              {label} <span className="font-normal tabular-nums text-muted-foreground">({count})</span>
            </button>
          ))}
        </div>
        <div className="mb-2 w-full sm:w-56">
          <label htmlFor={filterId} className="sr-only">Filter liked releases</label>
          <select id={filterId} className={selectClass} value={filter}
            onChange={(event) => setOverride({ hash, tab, filter: event.target.value as Filter })}>
            {filters.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
          </select>
        </div>
      </div>
      {error && <p role="alert" className="mt-2 text-destructive">{error}</p>}
      {note && <p role="status" className="mt-2 text-muted-foreground">{note}</p>}
      {anchorView.missingAnchor && !published && (
        <p role="status" className="mt-2 text-muted-foreground">That release is already logged or no longer in this list.</p>
      )}
      {published && (
        <p role="status" className="mt-2">
          Published <Link className={linkClass} href={`/albums/${published.slug}`}>{published.title}</Link>.
        </p>
      )}
      {visible.length ? (
        <div>
          {visible.length < report[tab].length && (
            <p className="mt-2 text-sm text-muted-foreground">Showing {visible.length} of {report[tab].length} releases</p>
          )}
          {visible.map((item) => (
            <LikedAlbumRow key={item.spotifyId} item={item} dismissed={tab === "dismissed"} busy={operation !== null}
              highlighted={anchorId === `liked-${item.spotifyId}`}
              onPublish={() => setSelected(item)}
              onSaveToSpotify={() => void run(`save:${item.spotifyId}`, async () => {
                const result = await cmsRequest<{ album: { title: string }; report: LikedUnloggedReport }>(
                  `${endpoint}/save-to-spotify`, "POST", { spotifyId: item.spotifyId },
                );
                setNote(`Saved ${result.album.title} to Spotify library and Listen-to.`);
                return result.report;
              })}
              onUnlike={() => void run(`unlike:${item.spotifyId}`, async () => {
                const result = await cmsRequest<{ removedTracks: number; report: LikedUnloggedReport }>(
                  `${endpoint}/unlike`, "POST", { spotifyId: item.spotifyId },
                );
                setNote(`Removed ${plural(result.removedTracks, "liked song")} for ${item.title} from Spotify.`);
                return result.report;
              })}
              onDismiss={() => void run(item.spotifyId, () => cmsRequest<LikedUnloggedReport>(`${endpoint}/dismiss`, "POST", {
                spotifyId: item.spotifyId, dismissed: tab !== "dismissed",
              }))} />
          ))}
        </div>
      ) : (
        <p className="border-b border-border py-6 text-muted-foreground">
          {report[tab].length ? "No releases match this filter. Choose All releases to see them."
            : tab === "dismissed" ? "No dismissed releases."
              : report.lastSyncAt ? "No liked releases to review." : "Scan Liked Songs to find releases to review."}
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
