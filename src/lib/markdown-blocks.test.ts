import { describe, expect, it } from "vitest";

import { joinMarkdownBlocks, splitMarkdownBlocks } from "@/lib/markdown-blocks";

describe("markdown-blocks", () => {
  it("preserves round-trip text across empty docs, headings, blank lines, lists, and quotes", () => {
    const samples = [
      "",
      "Single line review",
      "## Side A\n\nGreat **opener**.\n\n- Track 1\n- Track 2\n\n> Standout bridge",
      "\n\nLeading and trailing newlines\n\n",
    ];
    for (const sample of samples) {
      const blocks = splitMarkdownBlocks(sample);
      expect(joinMarkdownBlocks(blocks)).toBe(sample);
    }
  });

  it("keeps fenced code blocks intact as single blocks while splitting surrounding lines", () => {
    const doc = [
      "Intro line",
      "```ts",
      "const bpm = 120;",
      "const key = 'Am';",
      "```",
      "Closing line",
    ].join("\n");

    const blocks = splitMarkdownBlocks(doc);
    expect(blocks).toEqual([
      { kind: "line", text: "Intro line" },
      { kind: "fence", text: "```ts\nconst bpm = 120;\nconst key = 'Am';\n```" },
      { kind: "line", text: "Closing line" },
    ]);
    expect(joinMarkdownBlocks(blocks)).toBe(doc);
  });

  it("handles unclosed fences without dropping content", () => {
    const doc = "Before\n```\nstill typing";
    const blocks = splitMarkdownBlocks(doc);
    expect(blocks).toEqual([
      { kind: "line", text: "Before" },
      { kind: "fence", text: "```\nstill typing" },
    ]);
    expect(joinMarkdownBlocks(blocks)).toBe(doc);
  });
});
