import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { syntaxTree } from "@codemirror/language";
import { Compartment, type EditorState, type Range } from "@codemirror/state";
import {
  Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate, WidgetType,
} from "@codemirror/view";
import { GFM } from "@lezer/markdown";

class BulletWidget extends WidgetType {
  toDOM() {
    const span = document.createElement("span");
    span.className = "cm-md-bullet";
    span.setAttribute("aria-hidden", "true");
    span.textContent = "•";
    return span;
  }
  eq() {
    return true;
  }
}

class HorizontalRuleWidget extends WidgetType {
  toDOM() {
    const hr = document.createElement("hr");
    hr.className = "cm-md-hr";
    return hr;
  }
  eq() {
    return true;
  }
}

const hideDecoration = Decoration.replace({});
const bulletDecoration = Decoration.replace({ widget: new BulletWidget() });
const hrDecoration = Decoration.replace({ widget: new HorizontalRuleWidget() });

const syntaxMark = Decoration.mark({ class: "cm-md-syntax" });
const strongMark = Decoration.mark({ class: "cm-md-strong" });
const emMark = Decoration.mark({ class: "cm-md-em" });
const strikeMark = Decoration.mark({ class: "cm-md-strike" });
const codeMark = Decoration.mark({ class: "cm-md-code" });
const linkMark = Decoration.mark({ class: "cm-md-link" });
const listNumMark = Decoration.mark({ class: "cm-md-list-num" });
const quoteLineDeco = Decoration.line({ class: "cm-md-quote-line" });
const codeBlockLineDeco = Decoration.line({ class: "cm-md-codeblock-line" });
const headingLineDecos: Record<string, Decoration> = {
  ATXHeading1: Decoration.line({ class: "cm-md-h1" }),
  ATXHeading2: Decoration.line({ class: "cm-md-h2" }),
  ATXHeading3: Decoration.line({ class: "cm-md-h3" }),
  ATXHeading4: Decoration.line({ class: "cm-md-h4" }),
  ATXHeading5: Decoration.line({ class: "cm-md-h5" }),
  ATXHeading6: Decoration.line({ class: "cm-md-h6" }),
};

export function createMarkdownExtension() {
  return markdown({
    base: markdownLanguage,
    extensions: [GFM],
  });
}

/**
 * Returns true if any active selection range overlaps the line(s) covered by [from, to].
 * When the editor is not focused, returns false so the entire document renders as clean preview.
 */
export function isRangeOnActiveLine(
  state: EditorState,
  from: number,
  to: number,
  hasFocus: boolean,
): boolean {
  if (!hasFocus) return false;
  for (const range of state.selection.ranges) {
    const selStartLine = state.doc.lineAt(range.from).from;
    const selEndLine = state.doc.lineAt(range.to).to;
    if (from <= selEndLine && to >= selStartLine) return true;
  }
  return false;
}

export type LivePreviewOptions = {
  hasFocus: boolean;
  rawMode: boolean;
  visibleRanges?: ReadonlyArray<{ from: number; to: number }>;
};

export function buildLivePreviewDecorations(
  state: EditorState,
  options: LivePreviewOptions,
): DecorationSet {
  const { hasFocus, rawMode } = options;
  const ranges: Range<Decoration>[] = [];
  const doc = state.doc;
  const tree = syntaxTree(state);
  const scanRanges = options.visibleRanges ?? [{ from: 0, to: doc.length }];
  const decoratedQuoteLines = new Set<number>();
  const decoratedCodeLines = new Set<number>();
  const decoratedHeadingLines = new Set<number>();

  for (const { from: rangeFrom, to: rangeTo } of scanRanges) {
    tree.iterate({
      from: rangeFrom,
      to: rangeTo,
      enter(node) {
        const { name, from, to } = node;
        if (from > to) return;

        const active = rawMode || isRangeOnActiveLine(state, from, to, hasFocus);

        if (name in headingLineDecos) {
          const line = doc.lineAt(from);
          if (!decoratedHeadingLines.has(line.from)) {
            decoratedHeadingLines.add(line.from);
            ranges.push(headingLineDecos[name].range(line.from));
          }
          return;
        }

        if (name === "Blockquote") {
          const startLine = doc.lineAt(from).number;
          const endLine = doc.lineAt(Math.max(from, to)).number;
          for (let ln = startLine; ln <= endLine; ln++) {
            const line = doc.line(ln);
            if (!decoratedQuoteLines.has(line.from)) {
              decoratedQuoteLines.add(line.from);
              ranges.push(quoteLineDeco.range(line.from));
            }
          }
          return;
        }

        if (name === "FencedCode") {
          const startLine = doc.lineAt(from).number;
          const endLine = doc.lineAt(Math.max(from, to)).number;
          for (let ln = startLine; ln <= endLine; ln++) {
            const line = doc.line(ln);
            if (!decoratedCodeLines.has(line.from)) {
              decoratedCodeLines.add(line.from);
              ranges.push(codeBlockLineDeco.range(line.from));
            }
          }
          return;
        }

        if (name === "StrongEmphasis" && to > from) {
          ranges.push(strongMark.range(from, to));
          return;
        }
        if (name === "Emphasis" && to > from) {
          ranges.push(emMark.range(from, to));
          return;
        }
        if (name === "Strikethrough" && to > from) {
          ranges.push(strikeMark.range(from, to));
          return;
        }
        if (name === "InlineCode" && to > from) {
          ranges.push(codeMark.range(from, to));
          return;
        }

        if (name === "HorizontalRule") {
          if (!active && to > from) {
            ranges.push(hrDecoration.range(from, to));
          } else if (to > from) {
            ranges.push(syntaxMark.range(from, to));
          }
          return false;
        }

        if (name === "Link") {
          if (to > from) ranges.push(linkMark.range(from, to));
          return;
        }

        if (name === "LinkMark" || name === "URL") {
          if (!active && to > from) {
            ranges.push(hideDecoration.range(from, to));
          } else if (to > from) {
            ranges.push(syntaxMark.range(from, to));
          }
          return;
        }

        if (name === "HeaderMark") {
          // Include the single trailing space after `##` so hidden headings sit flush left.
          const afterChar = to < doc.length ? doc.sliceString(to, to + 1) : "";
          const hideEnd = afterChar === " " ? to + 1 : to;
          if (!active && hideEnd > from) {
            ranges.push(hideDecoration.range(from, hideEnd));
          } else if (to > from) {
            ranges.push(syntaxMark.range(from, to));
          }
          return;
        }

        if (name === "QuoteMark") {
          const afterChar = to < doc.length ? doc.sliceString(to, to + 1) : "";
          const hideEnd = afterChar === " " ? to + 1 : to;
          if (!active && hideEnd > from) {
            ranges.push(hideDecoration.range(from, hideEnd));
          } else if (to > from) {
            ranges.push(syntaxMark.range(from, to));
          }
          return;
        }

        if (name === "ListMark") {
          const markText = doc.sliceString(from, to).trim();
          const isUnordered = markText === "-" || markText === "*" || markText === "+";
          if (!active && isUnordered && to > from) {
            ranges.push(bulletDecoration.range(from, to));
          } else if (to > from) {
            ranges.push((isUnordered ? syntaxMark : listNumMark).range(from, to));
          }
          return;
        }

        if (name === "EmphasisMark" || name === "StrikethroughMark") {
          if (!active && to > from) {
            ranges.push(hideDecoration.range(from, to));
          } else if (to > from) {
            ranges.push(syntaxMark.range(from, to));
          }
          return;
        }

        if (name === "CodeMark") {
          const parentName = node.node.parent?.name;
          if (parentName === "InlineCode") {
            if (!active && to > from) ranges.push(hideDecoration.range(from, to));
            else if (to > from) ranges.push(syntaxMark.range(from, to));
          } else if (to > from) {
            ranges.push(syntaxMark.range(from, to));
          }
          return;
        }

        if (name === "CodeInfo" && to > from) {
          ranges.push(syntaxMark.range(from, to));
        }
      },
    });
  }

  return Decoration.set(ranges, true);
}

export function obsidianLivePreviewPlugin(rawMode: boolean) {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = buildLivePreviewDecorations(view.state, {
          hasFocus: view.hasFocus,
          rawMode,
          visibleRanges: view.visibleRanges,
        });
      }
      update(update: ViewUpdate) {
        if (
          update.docChanged ||
          update.selectionSet ||
          update.viewportChanged ||
          update.focusChanged
        ) {
          this.decorations = buildLivePreviewDecorations(update.state, {
            hasFocus: update.view.hasFocus,
            rawMode,
            visibleRanges: update.view.visibleRanges,
          });
        }
      }
    },
    { decorations: (plugin) => plugin.decorations },
  );
}

export function createLivePreviewCompartment() {
  return new Compartment();
}
