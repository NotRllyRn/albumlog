"use client";

import { Dices, LoaderCircle, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { PickedRecord } from "@/components/public/listen-to-queue";
import { PopularityFocus } from "@/components/public/popularity";
import type { QueueAlbum } from "@/components/public/types";
import { popularityWeight } from "@/lib/popularity";

import type { GraphAlbum, Mode, SimilarMatch } from "./types";

type Scope = "all" | "near";

/** Weighted pick among queued albums near the selection: popularity curve times similarity. */
async function pickNear(album: GraphAlbum, mode: Mode, focus: number, signal: AbortSignal) {
  const [similar, queue] = await Promise.all([
    fetch(`/api/similarity/${album.id}?mode=${mode}&limit=100`, { signal }).then((response) => {
      if (!response.ok) throw new Error();
      return response.json() as Promise<{ matches: SimilarMatch[] }>;
    }),
    fetch("/api/listen-to", { signal, cache: "no-store" }).then(async (response) => {
      if (!response.ok) throw new Error();
      return (await response.json() as { albums: QueueAlbum[] }).albums;
    }),
  ]);
  const queued = new Map(queue.map((item) => [item.id, item]));
  const pool = similar.matches.filter(({ id, status }) => status === "listen_to" && queued.has(id))
    .map((match) => ({ match, album: queued.get(match.id)! }))
    .sort((a, b) => Number(b.album.lastfmPlaycount ?? 0) - Number(a.album.lastfmPlaycount ?? 0));
  const weights = pool.map(({ match }, rank) => popularityWeight(rank, pool.length, focus) * (0.2 + Math.max(0, match.similarity)));
  let draw = Math.random() * weights.reduce((sum, weight) => sum + weight, 0);
  const chosen = pool.find((_, index) => (draw -= weights[index]) < 0) ?? pool.at(-1);
  return { album: chosen?.album ?? null, poolSize: pool.length };
}

export function RandomDialog({ selected, mode, onClose, onLocate, canLocate }: {
  selected: GraphAlbum | null;
  mode: Mode;
  onClose: () => void;
  onLocate: (id: string) => void;
  canLocate: (id: string) => boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const request = useRef<AbortController | null>(null);
  const [scope, setScope] = useState<Scope>(selected ? "near" : "all");
  const [focus, setFocus] = useState(50);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ album: QueueAlbum | null; note: string } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const element = dialog.current!;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    element.showModal();
    document.documentElement.classList.add("has-dialog");
    return () => {
      request.current?.abort();
      element.close();
      document.documentElement.classList.remove("has-dialog");
      opener?.focus({ preventScroll: true });
    };
  }, []);

  async function roll() {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setBusy(true);
    setError(null);
    try {
      if (scope === "near" && selected) {
        const { album, poolSize } = await pickNear(selected, mode, focus, signal);
        if (signal.aborted) return;
        setResult({
          album,
          note: album ? `From ${poolSize} queued record${poolSize === 1 ? "" : "s"} near “${selected.title}”.`
            : `Nothing in the queue sits near “${selected.title}” yet. Try the whole list.`,
        });
      } else {
        const response = await fetch(`/api/listen-to/random?popularityFocus=${focus}`, { cache: "no-store", signal });
        if (!response.ok) throw new Error();
        const body = await response.json() as { album: QueueAlbum | null; poolSize: number };
        if (signal.aborted) return;
        setResult({ album: body.album, note: body.album ? `From all ${body.poolSize} queued records.` : "The queue is empty right now." });
      }
    } catch {
      if (!signal.aborted) setError("Couldn’t reach the crate. Try again.");
    } finally {
      request.current = null;
      if (!signal.aborted) setBusy(false);
    }
  }

  const picked = result?.album;
  return (
    <dialog
      ref={dialog} className="pick-dialog" aria-labelledby="pick-title"
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}
    >
      <div className="pick-head">
        <h2 id="pick-title" className="pick-title">Pick from the Listen-to crate</h2>
        <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}><X aria-hidden="true" /></button>
      </div>
      <div className="pick-body">
        <div className="seg-row" role="group" aria-label="Draw from">
          <button type="button" className="pill" aria-pressed={scope === "all"} onClick={() => setScope("all")}>Whole list</button>
          <button
            type="button" className="pill" aria-pressed={scope === "near"} disabled={!selected}
            onClick={() => setScope("near")} title={selected ? undefined : "Select an album on the map first"}
          >
            Near selection
          </button>
        </div>
        {scope === "near" && selected && <p className="pick-context">Near <strong>{selected.title}</strong> · {mode} model</p>}
        <PopularityFocus value={focus} onChange={setFocus} />
        {error && <p className="picker-error" role="alert">{error}</p>}
        {result && (
          picked ? (
            <PickedRecord
              key={picked.id} album={picked} title="Your pick"
              onLocate={canLocate(picked.id) ? () => { onLocate(picked.id); onClose(); } : undefined}
            />
          ) : null
        )}
        {result && <p className="pick-note" role="status">{result.note}</p>}
      </div>
      <div className="pick-foot">
        <button type="button" className="btn-primary pick-btn" onClick={roll} disabled={busy}>
          {busy ? <LoaderCircle className="spin" aria-hidden="true" /> : <Dices aria-hidden="true" />}
          {result ? "Pick again" : "Pick random"}
        </button>
      </div>
    </dialog>
  );
}
