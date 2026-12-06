"use client";

import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";

import { Field } from "@/components/admin/cms-controls";
import { EditorialAlbumPicker } from "@/components/admin/editorial-album-picker";
import { EditorialFields, EditorialManagerLayout, useEditorialManager, type EditorialSummary } from "@/components/admin/editorial-manager";
import type { EditorialAlbum } from "@/components/public/editorial-album-card";
import { PostMarkdown } from "@/components/public/post-markdown";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { parseAlbumEmbeds } from "@/lib/post-embeds";

type PostDraft = { title: string; slug: string; excerpt: string | null; bodyMd: string; published: boolean };
const emptyPost: PostDraft = { title: "", slug: "", excerpt: "", bodyMd: "", published: false };
const toDraft = ({ title, slug, excerpt, bodyMd, published }: PostDraft): PostDraft => ({ title, slug, excerpt, bodyMd, published });

function PostPreview({ body }: { body: string }) {
  const deferred = useDeferredValue(body);
  const slugs = useMemo(() => parseAlbumEmbeds(deferred), [deferred]);
  const request = JSON.stringify(slugs);
  const [result, setResult] = useState<{ request: string; albums: Record<string, EditorialAlbum>; error?: string }>();
  const current = result?.request === request ? result : undefined;

  useEffect(() => {
    if (request === "[]") return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const response = await fetch("/api/admin/posts/preview", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: `{"slugs":${request}}`,
          signal: controller.signal,
        });
        if (!response.ok) throw new Error("Preview failed.");
        const { albums }: { albums: EditorialAlbum[] } = await response.json();
        if (!controller.signal.aborted) setResult({ request, albums: Object.fromEntries(albums.map((album) => [album.slug, album])) });
      } catch {
        if (!controller.signal.aborted) setResult({ request, albums: {}, error: "Couldn’t load album cards." });
      }
    }, 250);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [request]);

  const rendered = useMemo(() => <PostMarkdown body={deferred} albums={current?.albums ?? {}} />, [deferred, current]);
  return (
    <section className="min-w-0 rounded-md border border-border bg-background p-4" aria-labelledby="post-preview">
      <h2 className="mb-3 font-medium" id="post-preview">Preview</h2>
      {current?.error ? <p role="status" className="mb-2 text-destructive">{current.error}</p>
        : slugs.length > 0 && !current && <p role="status" className="mb-2 text-muted-foreground">Loading album cards…</p>}
      {deferred.trim() ? rendered : <p className="text-muted-foreground">Write Markdown to preview it here.</p>}
    </section>
  );
}

export function PostsManager({ posts }: { posts: EditorialSummary[] }) {
  const manager = useEditorialManager("post", posts, emptyPost);
  const { draft, setDraft, busy } = manager;
  const body = useRef<HTMLTextAreaElement>(null);
  const selection = useRef<{ start: number; end: number } | null>(null);

  function insertAlbum(slug: string) {
    const field = body.current;
    if (!field) return;
    const { start, end } = selection.current ?? { start: draft.bodyMd.length, end: draft.bodyMd.length };
    const token = `[[album:${slug}]]`;
    const next = draft.bodyMd.slice(0, start) + token + draft.bodyMd.slice(end);
    if (next.length > 200_000) return;
    setDraft({ ...draft, bodyMd: next });
    const caret = start + token.length;
    selection.current = { start: caret, end: caret };
    requestAnimationFrame(() => {
      field.focus();
      field.setSelectionRange(caret, caret);
    });
  }

  return (
    <EditorialManagerLayout title="Posts" singular="post" {...manager} select={(id) => {
      if (id !== manager.id) selection.current = null;
      manager.select(id, toDraft);
    }}>
      <form onSubmit={(event) => {
        event.preventDefault();
        manager.save(({ slug, excerpt, ...fields }) => ({ ...fields, slug: slug.trim() || undefined, excerpt: excerpt || null }), toDraft);
      }}>
        <fieldset disabled={busy} className="grid min-w-0 gap-4 rounded-lg border border-border bg-card p-4">
          <EditorialFields draft={draft} setDraft={setDraft} />
          <Field id="post-excerpt" label="Excerpt">
            <Textarea id="post-excerpt" rows={3} maxLength={20_000} value={draft.excerpt ?? ""} onChange={(event) => setDraft({ ...draft, excerpt: event.target.value })} />
          </Field>
          <div className="grid items-start gap-4 xl:grid-cols-2">
            <div className="grid min-w-0 gap-3">
              <Field id="post-body" label="Markdown" hint="Use [[album:slug]] to embed a catalog album.">
                <Textarea
                  ref={body} id="post-body" rows={14} maxLength={200_000} className="font-mono"
                  value={draft.bodyMd}
                  onChange={(event) => setDraft({ ...draft, bodyMd: event.target.value })}
                  onSelect={(event) => {
                    selection.current = { start: event.currentTarget.selectionStart, end: event.currentTarget.selectionEnd };
                  }}
                />
              </Field>
              <EditorialAlbumPicker key={manager.id ?? "new"} publicOnly label="Insert album card" onChoose={({ slug }) => insertAlbum(slug)} />
            </div>
            <PostPreview body={draft.bodyMd} />
          </div>
          <div className="flex flex-wrap gap-2">
            <Button type="submit">Save post</Button>
            {manager.id && <Button type="button" variant="outline" onClick={manager.remove}>Delete post</Button>}
          </div>
        </fieldset>
      </form>
    </EditorialManagerLayout>
  );
}
