export type MarkdownBlock = {
  kind: "line" | "fence";
  text: string;
};

const fenceOpen = /^ {0,3}(`{3,}|~{3,})/;

/**
 * Splits markdown into line blocks while keeping fenced code blocks (``` / ~~~) intact.
 * Round-trip invariant: `blocks.map((b) => b.text).join("\n") === value`.
 */
export function splitMarkdownBlocks(value: string): MarkdownBlock[] {
  const lines = value.split("\n");
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const match = fenceOpen.exec(line);
    if (match) {
      const markerChar = match[1][0];
      const markerLen = match[1].length;
      const closePattern = new RegExp(`^ {0,3}${markerChar}{${markerLen},}\\s*$`);
      const fenceLines = [line];
      i++;
      while (i < lines.length) {
        fenceLines.push(lines[i]);
        const closed = closePattern.test(lines[i]);
        i++;
        if (closed) break;
      }
      blocks.push({ kind: "fence", text: fenceLines.join("\n") });
    } else {
      blocks.push({ kind: "line", text: line });
      i++;
    }
  }

  return blocks.length ? blocks : [{ kind: "line", text: "" }];
}

export function joinMarkdownBlocks(blocks: ReadonlyArray<MarkdownBlock>): string {
  return blocks.map((b) => b.text).join("\n");
}
