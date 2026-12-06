import { fromMarkdown } from "mdast-util-from-markdown";

export const albumSlugPattern = /^[\p{Letter}\p{Number}]+(?:-[\p{Letter}\p{Number}]+)*$/u;

type MarkdownTree = ReturnType<typeof fromMarkdown>;
type MarkdownNode = {
  type: string;
  value?: string;
  children?: MarkdownNode[];
  position?: { start: { line: number } };
  data?: { hName: string; hProperties: { slug: string } };
};

// Explicit syntax works within prose. A bare catalog path must occupy its own line.
const embedPattern = /\[\[album:([^\]\r\n]+)\]\]|::album\[([^\]\r\n]+)\]|^[ \t]*\/albums\/([^\s/]+)[ \t]*(?=\r?$)/gmu;

function visitAlbumEmbeds(
  node: MarkdownNode,
  lines: string[],
  replace: (slug: string, literal: string) => MarkdownNode,
) {
  if (!node.children || ["link", "linkReference"].includes(node.type)) return;
  node.children = node.children.flatMap((child) => {
    if (child.type !== "text" || !child.value) {
      visitAlbumEmbeds(child, lines, replace);
      return [child];
    }
    const text = child.value;
    const result: MarkdownNode[] = [];
    let offset = 0;
    let line = (child.position?.start.line ?? 1) - 1;
    let newline = text.indexOf("\n");
    for (const match of text.matchAll(embedPattern)) {
      while (newline >= 0 && newline < match.index) {
        line++;
        newline = text.indexOf("\n", newline + 1);
      }
      let slug = match[1] ?? match[2] ?? match[3];
      if (match[3]) {
        if (node.type !== "paragraph" || lines[line]?.trim() !== match[0].trim()) continue;
        if (slug.includes("%")) {
          try {
            slug = decodeURIComponent(slug);
          } catch {
            continue;
          }
        }
      } else {
        const rawLine = lines[line] ?? "";
        if (rawLine.includes(`\\${match[0]}`) && rawLine.replaceAll(`\\${match[0]}`, "").indexOf(match[0]) === -1) {
          continue;
        }
      }
      if (slug.length > 255 || !albumSlugPattern.test(slug)) continue;
      if (offset < match.index) result.push({ type: "text", value: text.slice(offset, match.index) });
      result.push(replace(slug, match[0].trim()));
      offset = match.index + match[0].length;
    }
    if (!offset) return [child];
    if (offset < text.length) result.push({ type: "text", value: text.slice(offset) });
    return result;
  });
}

export function parseAlbumEmbeds(bodyMd: string) {
  if (!bodyMd.includes("album:") && !bodyMd.includes("::album[") && !bodyMd.includes("/albums/")) return [];
  const slugs = new Set<string>();
  visitAlbumEmbeds(fromMarkdown(bodyMd) as MarkdownNode, bodyMd.split(/\r\n?|\n/), (slug, literal) => {
    slugs.add(slug);
    return { type: "text", value: literal };
  });
  return [...slugs];
}

export function remarkAlbumEmbeds() {
  return (tree: MarkdownTree, file: { value: unknown }) => {
    visitAlbumEmbeds(tree as MarkdownNode, String(file.value).split(/\r\n?|\n/), (slug, literal) => ({
      type: "albumEmbed",
      data: { hName: "album-embed", hProperties: { slug } },
      children: [{ type: "text", value: literal }],
    }));
  };
}
