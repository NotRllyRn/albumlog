"use client";

import { ArrowDown, ArrowUp, GripVertical, X } from "lucide-react";
import { useRef, useState } from "react";

import { Field } from "@/components/admin/cms-controls";
import { EditorialAlbumPicker, type AlbumChoice } from "@/components/admin/editorial-album-picker";
import { EditorialFields, EditorialManagerLayout, useEditorialManager, type EditorialSummary } from "@/components/admin/editorial-manager";
import { EditorialAlbumCard, type EditorialAlbum } from "@/components/public/editorial-album-card";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";

type ListItem = { id: string; album: EditorialAlbum; blurb: string | null };
type ListDraft = { title: string; slug: string; description: string | null; published: boolean; ranked: boolean; items: ListItem[] };

const emptyList: ListDraft = { title: "", slug: "", description: "", published: false, ranked: true, items: [] };
const toDraft = ({ title, slug, description, published, ranked, items }: ListDraft): ListDraft => ({
  title, slug, description, published, ranked, items,
});

export function ListsManager({ lists }: { lists: EditorialSummary[] }) {
  const manager = useEditorialManager("list", lists, emptyList);
  const { draft, setDraft, busy } = manager;
  const drag = useRef<number | null>(null);
  const [dropIndex, setDropIndex] = useState<number | null>(null);

  function reorder(from: number, to: number) {
    if (from === to || from < 0 || to < 0 || from >= draft.items.length || to >= draft.items.length) return;
    const items = draft.items.slice();
    const [item] = items.splice(from, 1);
    items.splice(to, 0, item);
    setDraft({ ...draft, items });
  }

  function addAlbum({ artistName, ...album }: AlbumChoice) {
    setDraft({
      ...draft,
      items: [...draft.items, {
        id: `new:${album.id}`,
        album: { ...album, artists: artistName ? [{ name: artistName }] : [] },
        blurb: "",
      }],
    });
  }

  return (
    <EditorialManagerLayout title="Lists" singular="list" {...manager} select={(id) => manager.select(id, toDraft)}>
      <form onSubmit={(event) => {
        event.preventDefault();
        manager.save(({ items, slug, description, ...fields }) => ({
          ...fields, slug: slug.trim() || undefined, description: description || null,
          items: items.map(({ album, blurb }, position) => ({ albumId: album.id, position, blurb: blurb || null })),
        }), toDraft);
      }}>
        <fieldset disabled={busy} className="grid min-w-0 gap-4 rounded-lg border border-border bg-card p-4">
          <EditorialFields draft={draft} setDraft={setDraft} />
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={draft.ranked} onChange={(event) => setDraft({ ...draft, ranked: event.target.checked })} /> Ranked
          </label>
          <Field id="list-description" label="Introduction">
            <Textarea id="list-description" rows={4} maxLength={50_000} value={draft.description ?? ""} onChange={(event) => setDraft({ ...draft, description: event.target.value })} />
          </Field>
          <EditorialAlbumPicker key={manager.id ?? "new"} label="Add an album" onChoose={addAlbum} excluded={draft.items.map(({ album }) => album.id)} />
          {draft.items.length > 0 && (
            <ol aria-label="List albums" className="grid gap-2">
              {draft.items.map((item, index) => (
                <li
                  key={item.id}
                  className={`grid min-w-0 gap-2 rounded-md border p-3 ${dropIndex === index ? "border-primary" : "border-border"}`}
                  onDragOver={(event) => {
                    if (drag.current === null || busy) return;
                    event.preventDefault();
                    event.dataTransfer.dropEffect = "move";
                    setDropIndex(index);
                  }}
                  onDrop={(event) => {
                    if (drag.current === null || busy) return;
                    event.preventDefault();
                    reorder(drag.current, index);
                    drag.current = null;
                    setDropIndex(null);
                  }}
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span draggable={!busy} className="cursor-grab p-2" aria-hidden onDragStart={(event) => {
                      drag.current = index;
                      event.dataTransfer.effectAllowed = "move";
                      event.dataTransfer.setData("text/plain", item.album.title);
                    }} onDragEnd={() => {
                      drag.current = null;
                      setDropIndex(null);
                    }}><GripVertical size={17} /></span>
                    <span className="min-w-0 flex-1 wrap-anywhere font-medium">
                      {draft.ranked && `${String(index + 1).padStart(2, "0")} `}{item.album.title}
                    </span>
                    <div className="flex gap-1">
                      <Button type="button" size="icon" variant="ghost" aria-label={`Move ${item.album.title} up`} disabled={index === 0} onClick={() => reorder(index, index - 1)}><ArrowUp aria-hidden /></Button>
                      <Button type="button" size="icon" variant="ghost" aria-label={`Move ${item.album.title} down`} disabled={index === draft.items.length - 1} onClick={() => reorder(index, index + 1)}><ArrowDown aria-hidden /></Button>
                      <Button type="button" size="icon" variant="ghost" aria-label={`Remove ${item.album.title}`} onClick={() => setDraft({ ...draft, items: draft.items.filter(({ id }) => id !== item.id) })}><X aria-hidden /></Button>
                    </div>
                  </div>
                  <Textarea
                    aria-label={`Blurb for ${item.album.title}`} placeholder="Curator blurb" rows={2} maxLength={50_000}
                    value={item.blurb ?? ""} onChange={(event) => setDraft({
                      ...draft, items: draft.items.map((entry) => entry.id === item.id ? { ...entry, blurb: event.target.value } : entry),
                    })}
                  />
                </li>
              ))}
            </ol>
          )}
          <details>
            <summary className="font-medium">Preview list</summary>
            <div className="mt-3 grid gap-3 wrap-anywhere">
              <h2 className="admin-display text-3xl">{draft.title || "Untitled list"}</h2>
              {draft.description && <p className="whitespace-pre-wrap">{draft.description}</p>}
              {draft.items.map((item, index) => (
                <div key={item.id}>
                  {draft.ranked && <p className="text-sm font-medium text-primary">{String(index + 1).padStart(2, "0")}</p>}
                  <EditorialAlbumCard album={item.album} />
                  {item.blurb && <p className="mt-1 whitespace-pre-wrap">{item.blurb}</p>}
                </div>
              ))}
            </div>
          </details>
          <div className="flex flex-wrap gap-2">
            <Button type="submit">Save list</Button>
            {manager.id && <Button type="button" variant="outline" onClick={manager.remove}>Delete list</Button>}
          </div>
        </fieldset>
      </form>
    </EditorialManagerLayout>
  );
}
