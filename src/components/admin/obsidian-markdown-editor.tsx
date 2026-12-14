"use client";

import { Bold, Check, Heading2, Italic, List, Quote } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import Markdown from "react-markdown";

import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { joinMarkdownBlocks, splitMarkdownBlocks } from "@/lib/markdown-blocks";
import { cn } from "@/lib/utils";

type CaretTarget = {
  index: number;
  selectionStart: number;
  selectionEnd?: number;
};

function autoSizeTextarea(el: HTMLTextAreaElement | null) {
  if (!el) return;
  el.style.height = "0px";
  el.style.height = `${Math.max(28, el.scrollHeight)}px`;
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
  const [mode, setMode] = useState<"live" | "raw">("live");
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const [rawFocused, setRawFocused] = useState(false);
  const pendingCaretRef = useRef<CaretTarget | null>(null);
  const activeTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const rawTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);

  const blocks = useMemo(() => splitMarkdownBlocks(value), [value]);
  const safeActiveIndex = activeIndex === null ? null : Math.min(activeIndex, blocks.length - 1);

  useLayoutEffect(() => {
    if (mode !== "live" || safeActiveIndex === null) return;
    const el = activeTextareaRef.current;
    if (!el) return;
    autoSizeTextarea(el);
    const pending = pendingCaretRef.current;
    if (pending && pending.index === safeActiveIndex) {
      pendingCaretRef.current = null;
      el.focus();
      const start = Math.max(0, Math.min(pending.selectionStart, el.value.length));
      const end = Math.max(start, Math.min(pending.selectionEnd ?? start, el.value.length));
      el.setSelectionRange(start, end);
    }
  }, [mode, safeActiveIndex, value]);

  useEffect(() => {
    if (mode === "raw" && rawFocused) {
      rawTextareaRef.current?.focus();
    }
  }, [mode, rawFocused]);

  function focusBlock(index: number, caretPos?: number) {
    const clamped = Math.max(0, Math.min(index, blocks.length - 1));
    const text = blocks[clamped]?.text ?? "";
    pendingCaretRef.current = {
      index: clamped,
      selectionStart: caretPos ?? text.length,
    };
    setActiveIndex(clamped);
  }

  function updateBlockText(index: number, nextText: string) {
    const nextBlocks = blocks.map((b, i) => (i === index ? { ...b, text: nextText } : b));
    onChange(joinMarkdownBlocks(nextBlocks));
  }

  function handleBlockChange(index: number, nextText: string, selStart: number) {
    const block = blocks[index];
    // For normal single-line blocks, if user pastes multi-line text or mobile keyboard inserts a newline,
    // split into blocks immediately so previous lines render as Markdown preview.
    if (block?.kind === "line" && nextText.includes("\n")) {
      const normalized = nextText.replace(/\r\n?/g, "\n");
      const beforeCursor = normalized.slice(0, selStart);
      const addedLineOffset = (beforeCursor.match(/\n/g) ?? []).length;
      const lastNewlineBefore = beforeCursor.lastIndexOf("\n");
      const colInTargetLine = lastNewlineBefore >= 0 ? selStart - lastNewlineBefore - 1 : selStart;
      const parts = normalized.split("\n").map((line) => ({ kind: "line" as const, text: line }));
      const nextBlocks = [...blocks.slice(0, index), ...parts, ...blocks.slice(index + 1)];
      onChange(joinMarkdownBlocks(nextBlocks));
      const targetIndex = index + addedLineOffset;
      pendingCaretRef.current = { index: targetIndex, selectionStart: colInTargetLine };
      setActiveIndex(targetIndex);
      return;
    }
    updateBlockText(index, nextText);
  }

  function handleBlockKeyDown(index: number, event: React.KeyboardEvent<HTMLTextAreaElement>) {
    const el = event.currentTarget;
    const block = blocks[index];
    const start = el.selectionStart;
    const end = el.selectionEnd;

    if (event.key === "Escape") {
      event.preventDefault();
      el.blur();
      setActiveIndex(null);
      return;
    }

    if (event.key === "Enter" && block.kind === "line" && !event.shiftKey) {
      event.preventDefault();
      const before = block.text.slice(0, start);
      const after = block.text.slice(end);
      // Smart list continuation on Enter: if current line is a non-empty bullet/numbered item, continue it;
      // if it's an empty bullet ("- "), clear it instead.
      const bulletMatch = /^(\s*(?:[-*+]|\d+\.)\s+)(.*)$/.exec(before);
      let nextBefore = before;
      let nextAfter = after;
      let nextCaret = 0;
      if (bulletMatch && after === "") {
        const [, prefix, rest] = bulletMatch;
        if (!rest.trim()) {
          nextBefore = "";
        } else {
          const orderedMatch = /^(\s*)(\d+)\.\s+$/.exec(prefix);
          const nextPrefix = orderedMatch ? `${orderedMatch[1]}${Number(orderedMatch[2]) + 1}. ` : prefix;
          nextAfter = nextPrefix;
          nextCaret = nextPrefix.length;
        }
      }
      const nextBlocks = [
        ...blocks.slice(0, index),
        { kind: "line" as const, text: nextBefore },
        { kind: "line" as const, text: nextAfter },
        ...blocks.slice(index + 1),
      ];
      onChange(joinMarkdownBlocks(nextBlocks));
      pendingCaretRef.current = { index: index + 1, selectionStart: nextCaret };
      setActiveIndex(index + 1);
      return;
    }

    if (event.key === "Backspace" && start === 0 && end === 0 && index > 0 && block.kind === "line") {
      const prev = blocks[index - 1];
      if (prev.kind === "line") {
        event.preventDefault();
        const joinPos = prev.text.length;
        const merged = prev.text + block.text;
        const nextBlocks = [
          ...blocks.slice(0, index - 1),
          { kind: "line" as const, text: merged },
          ...blocks.slice(index + 1),
        ];
        onChange(joinMarkdownBlocks(nextBlocks));
        pendingCaretRef.current = { index: index - 1, selectionStart: joinPos };
        setActiveIndex(index - 1);
      }
      return;
    }

    if (event.key === "Delete" && start === block.text.length && end === block.text.length && index < blocks.length - 1 && block.kind === "line") {
      const next = blocks[index + 1];
      if (next.kind === "line") {
        event.preventDefault();
        const joinPos = block.text.length;
        const merged = block.text + next.text;
        const nextBlocks = [
          ...blocks.slice(0, index),
          { kind: "line" as const, text: merged },
          ...blocks.slice(index + 2),
        ];
        onChange(joinMarkdownBlocks(nextBlocks));
        pendingCaretRef.current = { index, selectionStart: joinPos };
      }
      return;
    }

    if (event.key === "ArrowUp" && index > 0) {
      const beforeCaret = block.text.slice(0, start);
      if (!beforeCaret.includes("\n") && (start === 0 || el.scrollHeight <= 36)) {
        event.preventDefault();
        const prevText = blocks[index - 1].text;
        focusBlock(index - 1, Math.min(start, prevText.length));
      }
      return;
    }

    if (event.key === "ArrowDown" && index < blocks.length - 1) {
      const afterCaret = block.text.slice(end);
      if (!afterCaret.includes("\n") && (end === block.text.length || el.scrollHeight <= 36)) {
        event.preventDefault();
        const nextText = blocks[index + 1].text;
        focusBlock(index + 1, Math.min(start, nextText.length));
      }
    }
  }

  function handleContainerBlur(event: React.FocusEvent<HTMLDivElement>) {
    const nextFocused = event.relatedTarget as Node | null;
    if (nextFocused && containerRef.current?.contains(nextFocused)) return;
    setActiveIndex(null);
  }

  function applyInlineFormat(prefix: string, suffix = prefix) {
    const el = mode === "raw" ? rawTextareaRef.current : activeTextareaRef.current;
    if (!el) return;
    const start = el.selectionStart;
    const end = el.selectionEnd;
    const current = el.value;
    const selected = current.slice(start, end);
    const nextText = current.slice(0, start) + prefix + selected + suffix + current.slice(end);
    const nextStart = start + prefix.length;
    const nextEnd = nextStart + selected.length;

    if (mode === "raw") {
      onChange(nextText);
      requestAnimationFrame(() => {
        rawTextareaRef.current?.focus();
        rawTextareaRef.current?.setSelectionRange(nextStart, nextEnd);
      });
    } else if (safeActiveIndex !== null) {
      pendingCaretRef.current = { index: safeActiveIndex, selectionStart: nextStart, selectionEnd: nextEnd };
      updateBlockText(safeActiveIndex, nextText);
    }
  }

  function toggleLinePrefix(prefix: string) {
    if (mode === "raw") {
      const el = rawTextareaRef.current;
      if (!el) return;
      const start = el.selectionStart;
      const lineStart = value.lastIndexOf("\n", start - 1) + 1;
      const hasPrefix = value.slice(lineStart).startsWith(prefix);
      const next = hasPrefix
        ? value.slice(0, lineStart) + value.slice(lineStart + prefix.length)
        : value.slice(0, lineStart) + prefix + value.slice(lineStart);
      onChange(next);
      const nextCaret = Math.max(lineStart, start + (hasPrefix ? -prefix.length : prefix.length));
      requestAnimationFrame(() => {
        rawTextareaRef.current?.focus();
        rawTextareaRef.current?.setSelectionRange(nextCaret, nextCaret);
      });
      return;
    }
    if (safeActiveIndex === null) return;
    const text = blocks[safeActiveIndex].text;
    const hasPrefix = text.startsWith(prefix);
    const nextText = hasPrefix ? text.slice(prefix.length) : prefix + text;
    pendingCaretRef.current = { index: safeActiveIndex, selectionStart: nextText.length };
    updateBlockText(safeActiveIndex, nextText);
  }

  const isEditing = mode === "raw" ? rawFocused : safeActiveIndex !== null;

  return (
    <div ref={containerRef} onBlur={handleContainerBlur}>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <label
          className="font-medium"
          htmlFor={mode === "raw" ? id : undefined}
          onClick={() => {
            if (mode === "live" && safeActiveIndex === null) focusBlock(blocks.length - 1);
          }}
        >
          {label}
        </label>
        <div className="admin-segment inline-flex" role="group" aria-label="Markdown editor mode">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-pressed={mode === "live"}
            onClick={() => setMode("live")}
          >
            Live
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-pressed={mode === "raw"}
            onClick={() => {
              setMode("raw");
              setActiveIndex(null);
            }}
          >
            Raw
          </Button>
        </div>
      </div>

      {isEditing && (
        <div
          className="mb-2 flex flex-wrap items-center gap-1 rounded-md border border-border bg-muted/40 p-1"
          onMouseDown={(event) => event.preventDefault()}
        >
          <Button type="button" variant="ghost" size="sm" className="h-9 px-2.5" aria-label="Bold"
            onClick={() => applyInlineFormat("**")}>
            <Bold className="size-4" aria-hidden />
          </Button>
          <Button type="button" variant="ghost" size="sm" className="h-9 px-2.5" aria-label="Italic"
            onClick={() => applyInlineFormat("*")}>
            <Italic className="size-4" aria-hidden />
          </Button>
          <Button type="button" variant="ghost" size="sm" className="h-9 px-2.5" aria-label="Heading"
            onClick={() => toggleLinePrefix("## ")}>
            <Heading2 className="size-4" aria-hidden />
          </Button>
          <Button type="button" variant="ghost" size="sm" className="h-9 px-2.5" aria-label="Quote"
            onClick={() => toggleLinePrefix("> ")}>
            <Quote className="size-4" aria-hidden />
          </Button>
          <Button type="button" variant="ghost" size="sm" className="h-9 px-2.5" aria-label="Bullet list"
            onClick={() => toggleLinePrefix("- ")}>
            <List className="size-4" aria-hidden />
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="ml-auto h-9 gap-1 px-3 text-xs"
            onClick={() => {
              activeTextareaRef.current?.blur();
              rawTextareaRef.current?.blur();
              setActiveIndex(null);
              setRawFocused(false);
            }}
          >
            <Check className="size-3.5" aria-hidden />Done
          </Button>
        </div>
      )}

      {mode === "raw" ? (
        rawFocused ? (
          <Textarea
            ref={rawTextareaRef}
            id={id}
            value={value}
            placeholder={placeholder}
            rows={12}
            className="min-h-[45vh] font-mono text-base leading-relaxed sm:min-h-72 sm:text-sm"
            onFocus={() => setRawFocused(true)}
            onBlur={() => setRawFocused(false)}
            onChange={(event) => onChange(event.target.value)}
          />
        ) : (
          <div
            role="textbox"
            tabIndex={0}
            aria-label={label}
            aria-multiline="true"
            onClick={() => setRawFocused(true)}
            onFocus={() => setRawFocused(true)}
            className="admin-markdown min-h-[45vh] cursor-text rounded-md border border-input bg-card px-4 py-3.5 text-base leading-relaxed break-words sm:min-h-72 sm:text-[0.95rem]"
          >
            {value.trim() ? (
              <Markdown skipHtml>{value}</Markdown>
            ) : (
              <p className="text-muted-foreground">{placeholder}</p>
            )}
          </div>
        )
      ) : safeActiveIndex === null ? (
        <div
          role="textbox"
          tabIndex={0}
          aria-label={label}
          aria-multiline="true"
          onClick={() => focusBlock(value.trim() ? blocks.length - 1 : 0)}
          onFocus={() => focusBlock(value.trim() ? blocks.length - 1 : 0)}
          className="admin-markdown min-h-[45vh] cursor-text rounded-md border border-input bg-card px-4 py-3.5 text-base leading-relaxed break-words transition-colors hover:border-ring/60 sm:min-h-72 sm:text-[0.95rem]"
        >
          {value.trim() ? (
            <Markdown skipHtml>{value}</Markdown>
          ) : (
            <p className="text-muted-foreground">{placeholder}</p>
          )}
        </div>
      ) : (
        <div
          className="min-h-[45vh] cursor-text rounded-md border border-ring bg-card px-4 py-3.5 text-base leading-relaxed ring-2 ring-ring/20 sm:min-h-72 sm:text-[0.95rem]"
          onClick={(event) => {
            if (event.target === event.currentTarget) {
              focusBlock(blocks.length - 1);
            }
          }}
        >
          <div className="space-y-1">
            {blocks.map((block, index) => {
              const isActive = index === safeActiveIndex;
              if (isActive) {
                return (
                  <textarea
                    key={`active-${index}`}
                    ref={activeTextareaRef}
                    id={id}
                    aria-label={`${label} line ${index + 1}`}
                    value={block.text}
                    placeholder={blocks.length === 1 && !value ? placeholder : undefined}
                    rows={1}
                    onChange={(event) => {
                      autoSizeTextarea(event.currentTarget);
                      handleBlockChange(index, event.target.value, event.target.selectionStart);
                    }}
                    onKeyDown={(event) => handleBlockKeyDown(index, event)}
                    className={cn(
                      "block w-full resize-none overflow-hidden rounded bg-muted/45 px-2 py-1 -mx-2 font-mono text-base leading-relaxed text-foreground outline-none sm:text-[0.92rem]",
                    )}
                  />
                );
              }

              if (!block.text.trim()) {
                return (
                  <div
                    key={`empty-${index}`}
                    onClick={() => focusBlock(index, 0)}
                    className="min-h-5 cursor-text rounded transition-colors hover:bg-muted/25"
                    aria-hidden="true"
                  />
                );
              }

              return (
                <div
                  key={`preview-${index}`}
                  onClick={() => focusBlock(index)}
                  className="admin-markdown cursor-text rounded px-1 py-0.5 -mx-1 break-words transition-colors hover:bg-muted/25"
                >
                  <Markdown skipHtml>{block.text}</Markdown>
                </div>
              );
            })}
          </div>
          <div
            className="min-h-16 cursor-text"
            onClick={() => {
              const last = blocks[blocks.length - 1];
              if (last?.text.trim()) {
                const next = [...blocks, { kind: "line" as const, text: "" }];
                onChange(joinMarkdownBlocks(next));
                pendingCaretRef.current = { index: next.length - 1, selectionStart: 0 };
                setActiveIndex(next.length - 1);
              } else {
                focusBlock(blocks.length - 1, 0);
              }
            }}
          />
        </div>
      )}
      <p className="mt-1.5 text-xs text-muted-foreground">
        Active line shows Markdown source; other lines render live. Tap outside or press Done to preview.
      </p>
    </div>
  );
}
