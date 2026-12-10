"use client";

import { useState, type ReactNode } from "react";

import { cmsRequest, Field } from "@/components/admin/cms-controls";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export type EditorialSummary = { id: string; title: string; published: boolean };
type EditorialDraft = { title: string; slug: string; published: boolean };

export function useEditorialManager<T extends EditorialDraft>(
  kind: "list" | "post",
  initial: EditorialSummary[],
  empty: T,
) {
  const [prevInitial, setPrevInitial] = useState(initial);
  const [records, setRecords] = useState(initial);
  if (initial !== prevInitial) {
    setPrevInitial(initial);
    setRecords(initial);
  }
  const [id, setId] = useState<string | null>(null);
  const [draft, setDraft] = useState(empty);
  const [saved, setSaved] = useState(empty);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const path = `/api/admin/${kind}s`;

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await action();
    } catch (error) {
      setError(error instanceof Error ? error.message : "Couldn’t complete the request.");
    } finally {
      setBusy(false);
    }
  }

  function select(next: string | null, load: (data: T) => T) {
    if (busy || (next !== null && next === id) || (next === null && id === null && draft === saved)) return;
    if (draft !== saved && !window.confirm("Discard unsaved changes?")) return;
    void run(async () => {
      const value = next ? load((await cmsRequest<Record<string, T>>(`${path}/${next}`))[kind]) : empty;
      setId(next);
      setDraft(value);
      setSaved(value);
    });
  }

  function save(toBody: (draft: T) => object, load: (data: T) => T) {
    if (busy) return;
    void run(async () => {
      const result = await cmsRequest<Record<string, T & EditorialSummary>>(id ? `${path}/${id}` : path, id ? "PATCH" : "POST", toBody(draft));
      const record = result[kind];
      const value = load(record);
      setId(record.id);
      setDraft(value);
      setSaved(value);
      setRecords((rows) => rows.some((row) => row.id === record.id)
        ? rows.map((row) => row.id === record.id ? record : row)
        : [record, ...rows]);
      setNotice("Saved.");
    });
  }

  function remove() {
    if (!id || busy || !window.confirm(`Delete “${saved.title}”?`)) return;
    void run(async () => {
      await cmsRequest(`${path}/${id}`, "DELETE");
      setRecords((rows) => rows.filter((row) => row.id !== id));
      setId(null);
      setDraft(empty);
      setSaved(empty);
      setNotice("Deleted.");
    });
  }

  return { records, id, draft, busy, error, notice, setDraft, select, save, remove };
}

export function EditorialManagerLayout({
  title, singular, records, id, busy, error, notice, select, children,
}: {
  title: string; singular: string; records: EditorialSummary[]; id: string | null;
  busy: boolean; error: string; notice: string; select: (id: string | null) => void; children: ReactNode;
}) {
  return (
    <section>
      <h1 className="admin-display mb-5 text-5xl leading-none">{title}</h1>
      <div className="grid gap-5 lg:grid-cols-[13rem_minmax(0,1fr)]">
        <div className="min-w-0">
          <Button type="button" variant="outline" className="w-full" disabled={busy} onClick={() => select(null)}>
            New {singular}
          </Button>
          {records.length > 0 && (
            <ul aria-label={title} className="mt-3 divide-y divide-border overflow-hidden rounded-md border border-border bg-card">
              {records.map((record) => (
                <li key={record.id}>
                  <button
                    type="button" aria-pressed={id === record.id} disabled={busy}
                    className="block w-full px-3 py-2 text-left wrap-anywhere hover:bg-muted aria-pressed:bg-accent"
                    onClick={() => select(record.id)}
                  >
                    <span className="block font-medium">{record.title}</span>
                    <span className="text-xs text-muted-foreground">{record.published ? "Published" : "Draft"}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
        <div className="min-w-0">
          {error && <p role="alert" className="mb-3 text-destructive">{error}</p>}
          {notice && <p role="status" className="mb-3 text-muted-foreground">{notice}</p>}
          {children}
        </div>
      </div>
    </section>
  );
}

export function EditorialFields<T extends EditorialDraft>({ draft, setDraft }: { draft: T; setDraft: (draft: T) => void }) {
  return (
    <>
      <Field label="Title" id="editorial-title">
        <Input id="editorial-title" required maxLength={500} value={draft.title} onChange={(event) => setDraft({ ...draft, title: event.target.value })} />
      </Field>
      <Field label="Slug" id="editorial-slug" hint="Leave blank when creating to generate it from the title.">
        <Input id="editorial-slug" maxLength={255} value={draft.slug} onChange={(event) => setDraft({ ...draft, slug: event.target.value })} />
      </Field>
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={draft.published} onChange={(event) => setDraft({ ...draft, published: event.target.checked })} /> Published
      </label>
    </>
  );
}
