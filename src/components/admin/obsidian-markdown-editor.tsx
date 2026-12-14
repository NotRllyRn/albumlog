"use client";

import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { markdownKeymap } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";
import { EditorView, keymap, placeholder as cmPlaceholder } from "@codemirror/view";
import { Bold, Check, Heading2, Italic, List, Quote } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import {
  createLivePreviewCompartment,
  createMarkdownExtension,
  obsidianLivePreviewPlugin,
} from "@/lib/obsidian-live-preview";
import { cn } from "@/lib/utils";

function wrapSelection(view: EditorView, marker: string) {
  const { from, to } = view.state.selection.main;
  const selected = view.state.sliceDoc(from, to);
  const before = view.state.sliceDoc(Math.max(0, from - marker.length), from);
  const after = view.state.sliceDoc(to, Math.min(view.state.doc.length, to + marker.length));

  // Unwrap if already wrapped with the same marker.
  if (before === marker && after === marker) {
    view.dispatch({
      changes: [
        { from: from - marker.length, to: from, insert: "" },
        { from: to, to: to + marker.length, insert: "" },
      ],
      selection: { anchor: from - marker.length, head: to - marker.length },
    });
    view.focus();
    return;
  }

  view.dispatch({
    changes: { from, to, insert: `${marker}${selected}${marker}` },
    selection: { anchor: from + marker.length, head: from + marker.length + selected.length },
  });
  view.focus();
}

function toggleLinePrefix(view: EditorView, prefix: string) {
  const { from, to } = view.state.selection.main;
  const startLine = view.state.doc.lineAt(from).number;
  const endLine = view.state.doc.lineAt(to).number;
  const lines = [];
  for (let ln = startLine; ln <= endLine; ln++) lines.push(view.state.doc.line(ln));
  const allHavePrefix = lines.every((line) => line.text.startsWith(prefix));

  const changes = lines.map((line) => (
    allHavePrefix
      ? { from: line.from, to: line.from + prefix.length, insert: "" }
      : { from: line.from, to: line.from, insert: prefix }
  ));
  view.dispatch({ changes });
  view.focus();
}

export function ObsidianMarkdownEditor({
  id = "review-body",
  label = "Review",
  value,
  onChange,
  placeholder = "Write your review in Markdown…",
}: {
  id?: string;
  label?: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
}) {
  const [rawMode, setRawMode] = useState(false);
  const [focused, setFocused] = useState(false);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const previewCompartmentRef = useRef(createLivePreviewCompartment());
  const onChangeRef = useRef(onChange);
  const initialValueRef = useRef(value);

  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);

  useEffect(() => {
    const parent = hostRef.current;
    if (!parent) return;

    const previewCompartment = previewCompartmentRef.current;
    const state = EditorState.create({
      doc: initialValueRef.current,
      extensions: [
        history(),
        createMarkdownExtension(),
        previewCompartment.of(obsidianLivePreviewPlugin(false)),
        keymap.of([
          {
            key: "Mod-b",
            run: (v) => {
              wrapSelection(v, "**");
              return true;
            },
          },
          {
            key: "Mod-i",
            run: (v) => {
              wrapSelection(v, "*");
              return true;
            },
          },
          ...markdownKeymap,
          ...defaultKeymap,
          ...historyKeymap,
        ]),
        EditorView.lineWrapping,
        cmPlaceholder(placeholder),
        EditorView.contentAttributes.of({
          id,
          "aria-label": label,
          "aria-multiline": "true",
          spellcheck: "true",
        }),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            onChangeRef.current(update.state.doc.toString());
          }
          if (update.focusChanged) {
            setFocused(update.view.hasFocus);
          }
        }),
      ],
    });

    const view = new EditorView({ state, parent });
    viewRef.current = view;
    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, [id, label, placeholder]);

  // Sync external value updates (e.g. album reload/reset) without disrupting typing.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const currentDoc = view.state.doc.toString();
    if (value !== currentDoc) {
      view.dispatch({
        changes: { from: 0, to: currentDoc.length, insert: value },
      });
    }
  }, [value]);

  // Switch between Obsidian Live Preview and Raw Markdown without losing selection or undo history.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: previewCompartmentRef.current.reconfigure(obsidianLivePreviewPlugin(rawMode)),
    });
  }, [rawMode]);

  return (
    <div>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <label
          className="cursor-pointer font-medium"
          htmlFor={id}
          onClick={() => viewRef.current?.focus()}
        >
          {label}
        </label>
        <div className="admin-segment inline-flex" role="group" aria-label="Markdown editor mode">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-pressed={!rawMode}
            onClick={() => setRawMode(false)}
          >
            Live
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-pressed={rawMode}
            onClick={() => setRawMode(true)}
          >
            Raw
          </Button>
        </div>
      </div>

      {focused && (
        <div
          className="mb-2 flex flex-wrap items-center gap-1 rounded-md border border-border bg-muted/40 p-1"
          onMouseDown={(event) => event.preventDefault()}
        >
          <Button type="button" variant="ghost" size="sm" className="h-9 px-2.5" aria-label="Bold"
            onClick={() => viewRef.current && wrapSelection(viewRef.current, "**")}>
            <Bold className="size-4" aria-hidden />
          </Button>
          <Button type="button" variant="ghost" size="sm" className="h-9 px-2.5" aria-label="Italic"
            onClick={() => viewRef.current && wrapSelection(viewRef.current, "*")}>
            <Italic className="size-4" aria-hidden />
          </Button>
          <Button type="button" variant="ghost" size="sm" className="h-9 px-2.5" aria-label="Heading"
            onClick={() => viewRef.current && toggleLinePrefix(viewRef.current, "## ")}>
            <Heading2 className="size-4" aria-hidden />
          </Button>
          <Button type="button" variant="ghost" size="sm" className="h-9 px-2.5" aria-label="Quote"
            onClick={() => viewRef.current && toggleLinePrefix(viewRef.current, "> ")}>
            <Quote className="size-4" aria-hidden />
          </Button>
          <Button type="button" variant="ghost" size="sm" className="h-9 px-2.5" aria-label="Bullet list"
            onClick={() => viewRef.current && toggleLinePrefix(viewRef.current, "- ")}>
            <List className="size-4" aria-hidden />
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="ml-auto h-9 gap-1 px-3 text-xs"
            onClick={() => {
              viewRef.current?.contentDOM.blur();
              setFocused(false);
            }}
          >
            <Check className="size-3.5" aria-hidden />Done
          </Button>
        </div>
      )}

      <div
        ref={hostRef}
        className={cn(
          "cm-obsidian rounded-md border border-input bg-card transition-colors",
          focused && "border-ring ring-2 ring-ring/20",
        )}
      />

      <p className="mt-1.5 text-xs text-muted-foreground">
        Obsidian live preview: active or selected lines show Markdown source; all other lines render formatted.
      </p>
    </div>
  );
}
