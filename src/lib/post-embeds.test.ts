import { fromMarkdown } from "mdast-util-from-markdown";
import { describe, expect, it } from "vitest";

import { parseAlbumEmbeds, remarkAlbumEmbeds } from "./post-embeds";

describe("post album embeds", () => {
  it("finds inline tokens, directives and standalone paths in order without duplicates", () => {
    expect(parseAlbumEmbeds("Try [[album:情熱-2]] and ::album[blue] *today*.\r\n/albums/jazz\r\n\r\n[[album:blue]]"))
      .toEqual(["情熱-2", "blue", "jazz"]);
  });

  it("skips malformed slugs, prose paths, links and code", () => {
    expect(parseAlbumEmbeds([
      "[[album:../private]] [[album:a b]] [[album:" + "a".repeat(256) + "]]",
      "Visit /albums/plain or */albums/emphasis*.",
      "`[[album:inline-code]]`",
      "[[album:link]](/elsewhere)",
      "",
      "```md",
      "/albums/fenced",
      "```",
      "",
      "    ::album[indented]",
    ].join("\n"))).toEqual([]);
  });

  it("accepts copied Unicode catalog paths and ignores malformed URL escapes", () => {
    expect(parseAlbumEmbeds("/albums/%E6%83%85%E7%86%B1-2\n\n/albums/%AA\n\n/albums/%2Fprivate"))
      .toEqual(["情熱-2"]);
  });

  it("preserves prose and duplicate cards in the rendered tree", () => {
    const body = "Play [[album:blue]] then [[album:blue]].";
    const tree = fromMarkdown(body);
    remarkAlbumEmbeds()(tree, { value: body });
    expect(tree.children[0]).toMatchObject({
      children: [
        { value: "Play " },
        { data: { hName: "album-embed", hProperties: { slug: "blue" } } },
        { value: " then " },
        { data: { hName: "album-embed", hProperties: { slug: "blue" } } },
        { value: "." },
      ],
    });
  });
});
