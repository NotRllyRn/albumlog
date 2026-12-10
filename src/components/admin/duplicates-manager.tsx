"use client";

import { ArrowRight, X } from "lucide-react";
import Link from "next/link";
import { useEffect, useId, useRef, useState } from "react";

import { AdminArtwork } from "@/components/admin/admin-artwork";
import { cmsRequest } from "@/components/admin/cms-controls";
import { Button } from "@/components/ui/button";
import type { DuplicateAction, DuplicateReview } from "@/lib/admin-duplicates";
import { mergeCompatibility } from "@/lib/album-identity";
import { statusLabels } from "@/lib/cms-labels";
import { mediaUrl } from "@/lib/media-path";

type Group = DuplicateReview["groups"][number] | DuplicateReview["ignoredGroups"][number];
type RunAction = (action: DuplicateAction, groupKey: string, message: string) => Promise<void>;
type LikedMatch = DuplicateReview["likedMatches"][number];

const matches = { mbid: "MusicBrainz", title: "title and artist", both: "MusicBrainz and title" };
const ignoredDate = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeZone: "UTC" });
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
const quoted = (title: string) => `“${title}”`;
const groupIdentity = (group: Group) => "ignoreId" in group ? group.ignoreId : group.groupKey;

function EditionGroup({ group, ignored, busy, onAction }: {
  group: Group; ignored: boolean; busy: boolean; onAction: RunAction;
}) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const [selection, setSelection] = useState<string[]>([]);
  const [target, setTarget] = useState("");
  const [confirmation, setConfirmation] = useState<"delete" | "merge" | null>(null);
  const [error, setError] = useState("");
  const editionIds = group.editions.map((edition) => edition.id);
  const selected = selection.filter((editionId) => editionIds.includes(editionId));
  const keeper = group.editions.find((edition) => edition.id === target && selected.includes(target));
  // The kept edition is never deleted or merged away. Clear Keep first to delete it.
  const others = group.editions.filter(({ id }) => selected.includes(id) && id !== keeper?.id);
  const unsafeMerge = keeper?.status === "listen_to" && others.some(({ status }) => status !== "listen_to");
  const compatibility = keeper ? others.map((source) => mergeCompatibility(keeper, source)) : [];
  const unmatchedMerge = compatibility.includes("unmatched");
  const conflictingMerge = compatibility.includes("metadata_conflict");
  const blockedMerge = unsafeMerge || unmatchedMerge || conflictingMerge;

  async function run(action: DuplicateAction, message: string) {
    setError("");
    try {
      await onAction(action, groupIdentity(group), message);
      dialog.current?.close();
      setSelection([]);
      setTarget("");
    } catch (error) {
      setError(error instanceof Error ? error.message : "Couldn’t update these editions.");
    }
  }

  function select(editionId: string, checked: boolean) {
    setSelection(checked ? [...selected, editionId] : selected.filter((id) => id !== editionId));
    if (!checked && editionId === target) setTarget("");
  }

  function confirm(action: "delete" | "merge") {
    setError("");
    setConfirmation(action);
    dialog.current?.showModal();
  }

  const hint = unsafeMerge ? "Keep a logged edition to merge it with a Listen-to entry"
    : unmatchedMerge ? "Choose a keeper that matches each selected source by artist and title or MusicBrainz"
    : conflictingMerge ? "Same-title releases with conflicting track counts or years need a shared MusicBrainz release group"
    : !selected.length ? "Select editions, then mark the one to keep"
    : !keeper ? `${selected.length} selected. Mark one Keep to merge`
      : `${selected.length} selected. Keeping ${quoted(keeper.title)}`;

  return (
    <section className="overflow-hidden rounded-xl border border-border bg-card" aria-labelledby={id}>
      <header className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3 px-4 pt-5 pb-4 sm:px-5">
        <div className="min-w-0">
          <h2 id={id} className="admin-display wrap-anywhere text-[1.75rem] leading-tight sm:text-[2rem]">{group.title}</h2>
          <p className="mt-1 wrap-anywhere text-muted-foreground">
            {group.artistName}
            {group.matchReason && (
              <span className="text-xs">{group.artistName && <span aria-hidden> · </span>}
                {plural(group.editions.length, "edition")}, matched by {matches[group.matchReason]}</span>
            )}
          </p>
        </div>
        {ignored ? (
          <div className="flex items-center gap-3">
            {"ignoredAt" in group && (
              <p className="text-xs text-muted-foreground">Ignored {ignoredDate.format(new Date(group.ignoredAt))}</p>
            )}
            <Button type="button" variant="outline" className="h-10" disabled={busy}
              onClick={() => void run({ action: "unignore", groupKey: group.groupKey, ignoreId: "ignoreId" in group ? group.ignoreId : undefined }, `${quoted(group.title)} restored to review`)}>
              Restore to review
            </Button>
          </div>
        ) : (
          <Button type="button" variant="outline" className="h-10 text-muted-foreground" disabled={busy}
            title="Keep these editions separate and stop flagging them"
            onClick={() => void run({ action: "ignore", groupKey: group.groupKey, albumIds: group.albumIds }, `${quoted(group.title)} moved to Ignored`)}>
            Ignore group
          </Button>
        )}
      </header>

      <fieldset className="min-w-0" disabled={busy}>
        <legend className="sr-only">Editions of {group.title}</legend>
        <ul className="divide-y divide-border border-y border-border">
          {group.editions.map((edition) => {
            const checked = selected.includes(edition.id);
            const kept = keeper?.id === edition.id;
            const facts = [
              statusLabels[edition.status],
              edition.hidden ? "Hidden" : null,
              edition.releaseYear,
              edition.totalTracks === null ? null : plural(edition.totalTracks, "track"),
              plural(edition.listenCount, "listen"),
            ].filter(Boolean);
            return (
              <li key={edition.id} data-kept={kept || undefined}
                className={`grid grid-cols-[auto_3rem_minmax(0,1fr)] items-center gap-x-3 gap-y-2 px-4 py-3 sm:grid-cols-[auto_3rem_minmax(0,1fr)_auto_6.5rem] sm:px-5 ${checked ? "bg-accent/40" : ""} ${kept ? "shadow-[inset_2px_0_0_var(--primary)]" : ""}`}>
                {ignored ? <span aria-hidden /> : (
                  <label className="-m-2 grid size-11 cursor-pointer place-items-center rounded-md hover:bg-muted">
                    <input type="checkbox" className="size-4 accent-primary" checked={checked}
                      onChange={(event) => select(edition.id, event.target.checked)} />
                    <span className="sr-only">Select {edition.title}</span>
                  </label>
                )}
                <AdminArtwork url={mediaUrl(edition.coverPath) ?? edition.coverUrl} className="size-12" />
                <div className="min-w-0">
                  <Link className="wrap-anywhere font-medium underline-offset-2 hover:underline" href={`/admin/albums/${edition.id}`}>
                    {edition.title}
                  </Link>
                  <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">{facts.join(" · ")}</p>
                </div>
                <p className="col-start-3 text-sm tabular-nums sm:col-start-auto sm:text-right">
                  {edition.rating === null ? <span className="text-muted-foreground">Unrated</span>
                    : <><span className="font-semibold">{edition.rating}</span><span className="text-muted-foreground">/100</span></>}
                </p>
                <div className="col-start-3 flex sm:col-start-auto sm:justify-end">
                  {!ignored && checked && (
                    <button type="button" aria-pressed={kept} onClick={() => setTarget(kept ? "" : edition.id)}
                      className={`h-8 rounded-md px-2.5 text-xs font-medium transition-colors ${kept
                        ? "bg-primary/10 text-primary hover:bg-primary/15" : "text-muted-foreground hover:bg-muted hover:text-foreground"}`}>
                      {kept ? "Keeping" : "Keep this"}<span className="sr-only"> {edition.title}</span>
                    </button>
                  )}
                </div>
              </li>
            );
          })}
          {!group.editions.length && <li className="px-4 py-4 text-muted-foreground sm:px-5">These editions are no longer in the catalog</li>}
        </ul>
      </fieldset>

      {!ignored && (
        <footer className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-5">
          <p className="min-w-0 wrap-anywhere text-xs text-muted-foreground" aria-live="polite">{hint}</p>
          <div className="flex min-w-0 flex-wrap justify-end gap-2">
            <Button type="button" variant="outline" className="h-10 text-destructive hover:text-destructive"
              disabled={busy || !others.length} onClick={() => confirm("delete")}>
              {others.length ? `Delete ${plural(others.length, "edition")}` : "Delete"}
            </Button>
            <Button type="button" className="h-10 max-w-full" disabled={busy || !keeper || !others.length || blockedMerge} onClick={() => confirm("merge")}>
              <span className="truncate">{keeper && others.length ? `Merge ${others.length} into ${quoted(keeper.title)}` : "Merge into kept"}</span>
            </Button>
          </div>
          {error && !confirmation && <p className="basis-full text-destructive" role="alert">{error}</p>}
        </footer>
      )}
      {ignored && error && <p className="px-4 py-3 text-destructive sm:px-5" role="alert">{error}</p>}

      <dialog ref={dialog} className="admin-delete-dialog" aria-labelledby={`${id}-confirm`} aria-describedby={`${id}-details`}
        onClose={() => setConfirmation(null)} onCancel={(event) => {
          if (busy) event.preventDefault();
          else setError("");
        }}>
        <h3 id={`${id}-confirm`} className="admin-display text-3xl">
          {confirmation === "merge" ? `Merge into ${quoted(keeper?.title ?? group.title)}?` : `Delete ${plural(others.length, "edition")}?`}
        </h3>
        <p id={`${id}-details`} className="mt-2 text-muted-foreground">
          {confirmation === "merge"
            ? "Listens, list entries, genres and likes move into the kept edition. Partial plays from alternate editions are cleared. The selected editions below are deleted along with their tracklists, ratings and reviews."
            : "The selected editions below and their tracklists, ratings, reviews and listen history are removed from albumlog."}
        </p>
        <ul className="mt-3 list-disc space-y-1 ps-5">
          {others.map((edition) => <li className="wrap-anywhere" key={edition.id}>{edition.title}</li>)}
        </ul>
        {keeper && <p className="mt-3 text-sm text-muted-foreground">Keeping <span className="text-foreground">{keeper.title}</span></p>}
        {error && <p className="mt-3 text-destructive" role="alert">{error}</p>}
        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" className="h-10" disabled={busy} onClick={() => {
            setError("");
            dialog.current?.close();
          }}>Cancel</Button>
          <Button type="button" variant={confirmation === "delete" ? "destructive" : "default"} className="h-10"
            disabled={busy || !others.length || (confirmation === "merge" && (!keeper || blockedMerge))} onClick={() => void (confirmation === "merge" && keeper
              ? run({ action: "merge", targetId: keeper.id, sourceIds: others.map(({ id }) => id) },
                `Merged ${plural(others.length, "edition")} into ${quoted(keeper.title)}`)
              : run({ action: "delete", albumIds: others.map(({ id }) => id) },
                `Deleted ${plural(others.length, "edition")} of ${quoted(group.title)}`))}>
            {busy ? (confirmation === "merge" ? "Merging…" : "Deleting…")
              : confirmation === "merge" ? "Merge editions" : `Delete ${plural(others.length, "edition")}`}
          </Button>
        </div>
      </dialog>
    </section>
  );
}

function LikedMatches({ items, busy, onDismiss }: {
  items: LikedMatch[]; busy: boolean; onDismiss: (item: LikedMatch) => void;
}) {
  if (!items.length) return null;
  return (
    <section aria-labelledby="liked-matches" className="mt-10 border-t border-border pt-6">
      <h2 id="liked-matches" className="admin-display text-2xl">Possible Spotify edition matches</h2>
      <p className="mt-1 text-muted-foreground">Compare these Liked Songs releases with editions you’ve logged. Open a release to log it separately, or move it to Dismissed in Liked unlogged.</p>
      <ul className="mt-4 divide-y divide-border border-y border-border">
        {items.map((item) => (
          <li key={item.spotifyId} id={`liked-match-${item.spotifyId}`} className="grid scroll-mt-24 gap-3 py-4 target:bg-accent/40 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] md:items-center md:gap-6">
            <div className="flex min-w-0 items-center gap-3">
              <AdminArtwork url={item.coverUrl} className="size-12" />
              <div className="min-w-0">
                <p className="wrap-anywhere font-medium">{item.title}</p>
                <p className="wrap-anywhere text-xs text-muted-foreground">
                  {[item.artistNames.join(", "), item.releaseDate?.slice(0, 4), item.totalTracks ? plural(item.totalTracks, "track") : null,
                    plural(item.likedTrackCount, "liked track")].filter(Boolean).join(" · ")}
                </p>
              </div>
            </div>
            <div className="flex min-w-0 items-start gap-2 text-sm">
              <ArrowRight aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
              <ul className="min-w-0 space-y-1">
                {item.potentialDuplicates.map((release) => (
                  <li key={release.id} className="flex min-w-0 items-center gap-2">
                    <AdminArtwork url={mediaUrl(release.coverPath) ?? release.coverUrl} className="size-8 rounded" />
                    <Link href={`/admin/albums/${release.id}`} className="min-w-0 wrap-anywhere underline-offset-2 hover:underline">
                      {release.title}
                    </Link>
                    <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                      {[statusLabels[release.status], release.releaseYear, release.totalTracks ? plural(release.totalTracks, "track") : null].filter(Boolean).join(" · ")}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
            <div className="flex flex-wrap gap-2 md:justify-end">
              <Button type="button" variant="ghost" className="h-10" disabled={busy} onClick={() => onDismiss(item)}>Dismiss</Button>
              <Button asChild variant="outline" className="h-10">
                <Link href={`/admin/liked-unlogged#liked-${item.spotifyId}`}>Open in Liked unlogged</Link>
              </Button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function DuplicatesManager({ initialReview }: { initialReview: DuplicateReview }) {
  const [prevInitial, setPrevInitial] = useState(initialReview);
  const [review, setReview] = useState(initialReview);
  if (initialReview !== prevInitial) {
    setPrevInitial(initialReview);
    setReview(initialReview);
  }
  const [ignored, setIgnored] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ text: string; tone: "ok" | "error" } | null>(null);
  const activeView = useRef<HTMLButtonElement>(null);
  const groups = ignored ? review.ignoredGroups : review.groups;

  useEffect(() => {
    if (notice?.tone !== "ok") return;
    const timer = setTimeout(() => setNotice(null), 6000);
    return () => clearTimeout(timer);
  }, [notice]);

  async function run(action: DuplicateAction, groupId: string, message: string) {
    setBusy(true);
    setNotice(null);
    try {
      const next = await cmsRequest<DuplicateReview>("/api/admin/duplicates", "POST", action);
      setReview(next);
      setNotice({ text: message, tone: "ok" });
      const visible = ignored ? next.ignoredGroups : next.groups;
      if (!visible.some((group) => groupIdentity(group) === groupId)) {
        requestAnimationFrame(() => activeView.current?.focus());
      }
    } finally {
      setBusy(false);
    }
  }

  async function dismissLiked(item: LikedMatch) {
    setBusy(true);
    setNotice(null);
    try {
      await cmsRequest("/api/admin/liked-unlogged/dismiss", "POST", { spotifyId: item.spotifyId, dismissed: true });
      setReview((current) => ({ ...current, likedMatches: current.likedMatches.filter(({ spotifyId }) => spotifyId !== item.spotifyId) }));
      setNotice({ text: `${quoted(item.title)} dismissed from Liked unlogged`, tone: "ok" });
    } catch (error) {
      setNotice({ text: error instanceof Error ? error.message : "Couldn’t dismiss this release.", tone: "error" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="max-w-[60rem]">
      <header className="mb-6">
        <h1 className="admin-display text-5xl leading-none sm:text-6xl">Duplicate editions</h1>
        <p className="mt-2 text-muted-foreground">Merge, delete or keep apart different editions of the same record</p>
      </header>

      <div className="mb-4 flex gap-2 border-b border-border" role="group" aria-label="Duplicate edition views">
        {[false, true].map((value) => (
          <button key={String(value)} type="button" ref={ignored === value ? activeView : null} aria-pressed={ignored === value} disabled={busy}
            onClick={() => {
              setIgnored(value);
              setNotice(null);
            }}
            className="-mb-px min-h-11 border-b-2 border-transparent px-3 font-medium text-muted-foreground transition-colors hover:text-foreground aria-pressed:border-primary aria-pressed:text-foreground">
            {value ? "Ignored" : "To review"}{" "}
            <span className="font-normal tabular-nums text-muted-foreground">({value ? review.ignoredGroups.length : review.groups.length})</span>
          </button>
        ))}
      </div>

      <div role="status" aria-live="polite">
        {notice && (
          <div className={`mb-4 flex items-center justify-between gap-3 rounded-lg border px-4 py-2.5 ${notice.tone === "ok"
            ? "border-[color-mix(in_srgb,var(--admin-green)_25%,transparent)] bg-[var(--admin-green-bg)] text-[var(--admin-green)]"
            : "border-destructive/30 bg-destructive/5 text-destructive"}`}>
            <p className="min-w-0 wrap-anywhere">{notice.text}</p>
            <button type="button" className="-my-1 grid size-8 shrink-0 place-items-center rounded-md hover:bg-black/5" onClick={() => setNotice(null)}>
              <X aria-hidden className="size-4" /><span className="sr-only">Dismiss message</span>
            </button>
          </div>
        )}
      </div>

      {groups.length ? (
        <div className="space-y-4">
          {groups.map((group) => <EditionGroup key={`${ignored}-${groupIdentity(group)}`} group={group} ignored={ignored} busy={busy} onAction={run} />)}
        </div>
      ) : (
        <p className="rounded-xl border border-border bg-card px-5 py-6 text-muted-foreground">
          {ignored ? "No ignored groups. Groups you ignore show up here so you can restore them" : "No duplicate editions to review"}
        </p>
      )}

      {!ignored && <LikedMatches items={review.likedMatches} busy={busy} onDismiss={(item) => void dismissLiked(item)} />}
    </div>
  );
}
