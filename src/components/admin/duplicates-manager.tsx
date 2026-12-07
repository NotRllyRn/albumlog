"use client";

import Link from "next/link";
import { useId, useRef, useState } from "react";

import { AdminArtwork } from "@/components/admin/admin-artwork";
import { cmsRequest } from "@/components/admin/cms-controls";
import { Button } from "@/components/ui/button";
import type { DuplicateAction, DuplicateReview } from "@/lib/admin-duplicates";
import { statusLabels } from "@/lib/cms-labels";
import { mediaUrl } from "@/lib/media-path";

type Group = DuplicateReview["groups"][number] | DuplicateReview["ignoredGroups"][number];
const matches = { mbid: "MusicBrainz", title: "Title and artist", both: "MusicBrainz and title" };
const actionMessages = {
  merge: "Editions merged.",
  delete: "Selected editions deleted.",
  ignore: "Group moved to Ignored.",
  unignore: "Group restored to review.",
};
type RunAction = (action: DuplicateAction, groupKey: string) => Promise<void>;

function EditionGroup({ group, ignored, busy, onAction }: {
  group: Group; ignored: boolean; busy: boolean; onAction: RunAction;
}) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const [selection, setSelection] = useState<string[]>([]);
  const [target, setTarget] = useState("");
  const [confirmation, setConfirmation] = useState<"delete" | "merge" | null>(null);
  const [error, setError] = useState("");
  const editions = group.editions.map((edition) => edition.id);
  const selected = selection.filter((editionId) => editions.includes(editionId));
  const keeper = group.editions.find((edition) => edition.id === target && selected.includes(target));
  const changed = group.editions.filter(({ id }) => selected.includes(id) && (confirmation === "delete" || id !== target));

  async function run(action: DuplicateAction) {
    setError("");
    try {
      await onAction(action, group.groupKey);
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

  return (
    <section className="overflow-hidden rounded-lg border border-border bg-card" aria-labelledby={id}>
      <header className="flex flex-wrap items-end justify-between gap-x-5 gap-y-2 px-4 py-4 sm:px-5">
        <div className="min-w-0">
          <h2 id={id} className="admin-display wrap-anywhere text-[2rem] leading-tight">{group.title}</h2>
          {group.artistName && <p className="wrap-anywhere text-muted-foreground">{group.artistName}</p>}
        </div>
        {group.matchReason && (
          <p className="text-xs text-muted-foreground">{group.editions.length} editions · {matches[group.matchReason]}</p>
        )}
      </header>

      <fieldset className="min-w-0" disabled={busy}>
        <legend className="sr-only">Editions of {group.title}</legend>
        <ul className="divide-y divide-border border-y border-border">
          {group.editions.map((edition) => {
            const checked = selected.includes(edition.id);
            const facts = [
              edition.releaseYear,
              edition.totalTracks === null ? null : `${edition.totalTracks} ${edition.totalTracks === 1 ? "track" : "tracks"}`,
              `${edition.listenCount} ${edition.listenCount === 1 ? "listen" : "listens"}`,
              edition.rating === null ? null : `${edition.rating}/100`,
            ].filter((fact) => fact !== null);
            return (
              <li key={edition.id} className={`flex flex-wrap items-center justify-between gap-x-5 gap-y-1 px-4 py-3 sm:flex-nowrap sm:px-5 ${checked ? "bg-accent/45" : ""}`}>
                <div className="flex min-w-0 flex-1 basis-full items-center gap-3 sm:basis-auto">
                  <AdminArtwork url={mediaUrl(edition.coverPath) ?? edition.coverUrl} className="size-12" />
                  <div className="min-w-0">
                    <Link className="wrap-anywhere font-medium hover:underline focus-visible:underline" href={`/admin/albums/${edition.id}`}>
                      {edition.title}
                    </Link>
                    <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                      {[statusLabels[edition.status], edition.hidden ? "Hidden" : null, ...facts].filter(Boolean).join(" · ")}
                    </p>
                  </div>
                </div>
                {!ignored && (
                  <div className="flex shrink-0 gap-2">
                    <label className="flex min-h-11 min-w-20 cursor-pointer items-center gap-2 rounded-md px-2 text-xs text-muted-foreground hover:bg-muted focus-within:ring-2 focus-within:ring-ring">
                      <input type="checkbox" className="size-4 accent-primary" checked={checked} onChange={(event) => select(edition.id, event.target.checked)} />
                      Select<span className="sr-only"> {edition.title}</span>
                    </label>
                    <label className="flex min-h-11 min-w-20 cursor-pointer items-center gap-2 rounded-md px-2 text-xs text-muted-foreground hover:bg-muted focus-within:ring-2 focus-within:ring-ring has-disabled:cursor-default has-disabled:opacity-50 has-disabled:hover:bg-transparent">
                      <input type="radio" className="size-4 accent-primary" name={`keep-${id}`} checked={keeper?.id === edition.id}
                        disabled={!checked} onChange={() => setTarget(edition.id)} />
                      Keep<span className="sr-only"> {edition.title}</span>
                    </label>
                  </div>
                )}
              </li>
            );
          })}
          {!group.editions.length && <li className="px-4 py-4 text-muted-foreground sm:px-5">These editions are no longer in the catalog.</li>}
        </ul>
      </fieldset>

      <footer className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-5">
        {ignored ? (
          <>
            <p className="text-xs text-muted-foreground">
              Ignored {"ignoredAt" in group && new Intl.DateTimeFormat("en", { dateStyle: "medium", timeZone: "UTC" }).format(new Date(group.ignoredAt))}
            </p>
            <Button type="button" variant="outline" className="min-h-11" disabled={busy} onClick={() => void run({ action: "unignore", groupKey: group.groupKey })}>Restore</Button>
          </>
        ) : (
          <>
            <p className="text-xs text-muted-foreground" aria-live="polite">
              {!selected.length ? "Select editions to merge or delete." : keeper || selected.length === 1
                ? `${selected.length} selected` : `${selected.length} selected · Choose one to keep when merging`}
            </p>
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="ghost" className="min-h-11" disabled={busy}
                onClick={() => void run({ action: "ignore", groupKey: group.groupKey, albumIds: group.albumIds })}>Ignore</Button>
              <Button type="button" variant="outline" className="min-h-11 text-destructive hover:text-destructive"
                disabled={busy || !selected.length} onClick={() => confirm("delete")}>Delete selected</Button>
              <Button type="button" className="min-h-11" disabled={busy || selected.length < 2 || !keeper}
                onClick={() => confirm("merge")}>Merge selected</Button>
            </div>
          </>
        )}
        {error && !confirmation && <p className="basis-full text-destructive" role="alert">{error}</p>}
      </footer>

      <dialog ref={dialog} className="admin-delete-dialog" aria-labelledby={`${id}-confirm`} aria-describedby={`${id}-details`}
        onClose={() => setConfirmation(null)} onCancel={(event) => {
          if (busy) event.preventDefault();
          else setError("");
        }}>
        <h3 id={`${id}-confirm`} className="admin-display text-3xl">{confirmation === "merge" ? "Merge selected editions?" : "Delete selected editions?"}</h3>
        <p id={`${id}-details`} className="mt-2 text-muted-foreground">
          {confirmation === "merge" ? <>Keep <strong>{keeper?.title}</strong> and move listens, list entries, genres, and likes into it. The source editions and their reviews will be deleted.</>
            : "These editions, their reviews, and their listen history will be deleted from albumlog."}
        </p>
        <ul className="mt-3 list-disc space-y-1 ps-5">
          {changed.map((edition) => <li className="wrap-anywhere" key={edition.id}>{edition.title}</li>)}
        </ul>
        {error && <p className="mt-3 text-destructive" role="alert">{error}</p>}
        <div className="mt-4 flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" className="min-h-11" disabled={busy} onClick={() => {
            setError("");
            dialog.current?.close();
          }}>Cancel</Button>
          <Button type="button" variant={confirmation === "delete" ? "destructive" : "default"} className="min-h-11"
            disabled={busy || !changed.length} onClick={() => void run(confirmation === "merge"
              ? { action: "merge", targetId: target, sourceIds: changed.map(({ id }) => id) }
              : { action: "delete", albumIds: changed.map(({ id }) => id) })}>
            {busy ? (confirmation === "merge" ? "Merging…" : "Deleting…") : (confirmation === "merge" ? "Merge editions" : "Delete editions")}
          </Button>
        </div>
      </dialog>
    </section>
  );
}

export function DuplicatesManager({ initialReview }: { initialReview: DuplicateReview }) {
  const [review, setReview] = useState(initialReview);
  const [ignored, setIgnored] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const activeView = useRef<HTMLButtonElement>(null);
  const groups = ignored ? review.ignoredGroups : review.groups;

  async function run(action: DuplicateAction, groupKey: string) {
    setBusy(true);
    setNotice("");
    try {
      const next = await cmsRequest<DuplicateReview>("/api/admin/duplicates", "POST", action);
      setReview(next);
      setNotice(actionMessages[action.action]);
      const visible = ignored ? next.ignoredGroups : next.groups;
      if (!visible.some((group) => group.groupKey === groupKey)) {
        requestAnimationFrame(() => activeView.current?.focus());
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="max-w-5xl">
      <header className="mb-6">
        <h1 className="admin-display text-5xl leading-none sm:text-6xl">Duplicate editions</h1>
        <p className="mt-2 text-muted-foreground">Review different editions of the same record.</p>
      </header>

      <div className="mb-4 flex gap-2 border-b border-border" role="group" aria-label="Duplicate edition views">
        {[false, true].map((value) => (
          <button key={String(value)} type="button" ref={ignored === value ? activeView : null} aria-pressed={ignored === value} disabled={busy}
            onClick={() => setIgnored(value)}
            className="min-h-11 border-b-2 border-transparent px-3 font-medium text-muted-foreground hover:text-foreground aria-pressed:border-primary aria-pressed:text-foreground">
            {value ? "Ignored" : "Duplicates"} <span className="tabular-nums text-muted-foreground">({value ? review.ignoredGroups.length : review.groups.length})</span>
          </button>
        ))}
      </div>

      <p role="status" className={notice ? "mb-4 text-[var(--admin-green)]" : "sr-only"}>{notice}</p>
      {groups.length ? (
        <div className="space-y-4">
          {groups.map((group) => <EditionGroup key={`${ignored}-${group.groupKey}`} group={group} ignored={ignored} busy={busy} onAction={run} />)}
        </div>
      ) : (
        <p className="rounded-lg border border-border bg-card px-4 py-5 text-muted-foreground">
          {ignored ? "No ignored groups." : "No duplicate editions to review."}
        </p>
      )}
    </div>
  );
}
