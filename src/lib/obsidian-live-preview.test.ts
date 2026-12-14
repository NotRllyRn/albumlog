import { EditorSelection, EditorState } from "@codemirror/state";
import { describe, expect, it } from "vitest";

import {
  buildLivePreviewDecorations,
  createMarkdownExtension,
  isRangeOnActiveLine,
} from "@/lib/obsidian-live-preview";

function makeState(doc: string, selection?: EditorSelection) {
  return EditorState.create({
    doc,
    selection,
    extensions: [createMarkdownExtension()],
  });
}

function hiddenSlices(state: EditorState, options: { hasFocus: boolean; rawMode: boolean }): string[] {
  const decoSet = buildLivePreviewDecorations(state, options);
  const hidden: string[] = [];
  const iter = decoSet.iter();
  while (iter.value) {
    // Decoration.mark/line always sets spec.class; Decoration.replace has no spec.class.
    if (!("class" in iter.value.spec) && iter.to > iter.from) {
      hidden.push(state.doc.sliceString(iter.from, iter.to));
    }
    iter.next();
  }
  return hidden;
}

describe("obsidian-live-preview (CodeMirror 6)", () => {
  const sampleDoc = [
    "## Side A",
    "Great **opener** with *warm* bass and `analog` tape.",
    "> Standout bridge",
    "- First track",
    "Check [notes](https://example.com) here.",
  ].join("\n");

  it("hides all markdown syntax tokens when unfocused so the entire box shows clean preview", () => {
    const state = makeState(sampleDoc, EditorSelection.single(0));
    expect(isRangeOnActiveLine(state, 0, 5, false)).toBe(false);
    expect(hiddenSlices(state, { hasFocus: false, rawMode: false })).toEqual([
      "## ",
      "**",
      "**",
      "*",
      "*",
      "`",
      "`",
      "> ",
      "-",
      "[",
      "]",
      "(",
      "https://example.com",
      ")",
    ]);
  });

  it("reveals syntax ONLY on the active cursor line while keeping other lines rendered", () => {
    // Cursor inside line 2 ("Great **opener**...")
    const line2Start = stateLineStart(sampleDoc, 2);
    const state = makeState(sampleDoc, EditorSelection.single(line2Start + 3));
    const hidden = hiddenSlices(state, { hasFocus: true, rawMode: false });

    // Line 2 tokens (**, *, `) should be visible (NOT hidden)
    expect(hidden).not.toContain("**");
    expect(hidden).not.toContain("*");
    expect(hidden).not.toContain("`");
    // Line 1 (## ), Line 3 (> ), Line 4 (-), Line 5 ([link](url)) remain hidden (previewed)
    expect(hidden).toContain("## ");
    expect(hidden).toContain("> ");
    expect(hidden).toContain("-");
    expect(hidden).toContain("https://example.com");
  });

  it("reveals syntax across ALL lines touched by a multi-line selection (including Cmd+A select all)", () => {
    // Select across lines 1 through 3
    const line3End = sampleDoc.indexOf("> Standout bridge") + "> Standout bridge".length;
    const multiState = makeState(sampleDoc, EditorSelection.single(0, line3End));
    const multiHidden = hiddenSlices(multiState, { hasFocus: true, rawMode: false });
    expect(multiHidden).not.toContain("## ");
    expect(multiHidden).not.toContain("**");
    expect(multiHidden).not.toContain("> ");
    // Lines 4 & 5 outside the selection still render formatted
    expect(multiHidden).toContain("-");
    expect(multiHidden).toContain("https://example.com");

    // Cmd+A (select entire document) -> ZERO hidden tokens (full source revealed)
    const selectAllState = makeState(sampleDoc, EditorSelection.single(0, sampleDoc.length));
    expect(hiddenSlices(selectAllState, { hasFocus: true, rawMode: false })).toEqual([]);
  });

  it("shows full raw syntax in rawMode even when unfocused", () => {
    const state = makeState(sampleDoc, EditorSelection.single(0));
    expect(hiddenSlices(state, { hasFocus: false, rawMode: true })).toEqual([]);
  });
});

function stateLineStart(doc: string, lineNumber: number): number {
  return doc.split("\n").slice(0, lineNumber - 1).reduce((sum, l) => sum + l.length + 1, 0);
}
