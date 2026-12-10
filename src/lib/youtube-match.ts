const trackPrefixRe = /^\s*(?:\d{1,2}\s*[.\-)\]:]+\s*|\d{1,2}\s+(?=[A-Za-z\u00c0-\u024f\u0400-\u04ff\u3040-\u30ff\u4e00-\u9fff]))/;
const noiseTagRe = /\s*[(\[]\s*(?:official(?:\s+music)?\s+(?:audio|video)|audio|lyrics?(?:\s+video)?|visuali[sz]er|hd|hq|4k|full(?:\s+version)?|complete(?:\s+version)?|original(?:\s+mix)?|explicit|clean|remaster(?:ed)?(?:\s+\d{4})?|topic|music\s+video|feat\.?[^)\]]*|ft\.?[^)\]]*)\s*[)\]]/gi;

function normKey(value: string) {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/['’‘`´]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9\u0400-\u04ff\u3040-\u30ff\u4e00-\u9fff]+/g, " ")
    .trim();
}

function segmentVariants(title: string): string[] {
  const cleaned = title.replace(noiseTagRe, "").trim();
  const raw = [cleaned];
  const stripped = cleaned.replace(trackPrefixRe, "").trim();
  if (stripped && stripped !== cleaned) raw.push(stripped);
  for (const sep of [" - ", " – ", " — ", " | ", ": "]) {
    for (const v of [...raw]) {
      if (v.includes(sep)) {
        for (const part of v.split(sep)) {
          const trimmed = part.trim();
          if (trimmed) raw.push(trimmed.replace(trackPrefixRe, "").trim() || trimmed);
        }
      }
    }
  }
  const keys = new Set<string>();
  for (const v of raw) {
    const k = normKey(v);
    if (k) keys.add(k);
  }
  return [...keys];
}

function bigrams(text: string): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i < text.length - 1; i++) out.add(text.slice(i, i + 2));
  return out;
}

export function fuzzyTitleScore(trackTitle: string, segmentTitle: string): number {
  const tk = normKey(trackTitle.replace(noiseTagRe, ""));
  const segKeys = segmentVariants(segmentTitle);
  if (!tk || !segKeys.length) return 0;

  let best = 0;
  const tTokens = new Set(tk.split(" ").filter(Boolean));
  for (const sk of segKeys) {
    if (sk === tk) return 1;
    if (tk.length >= 4 && sk.length >= 4 && (tk.includes(sk) || sk.includes(tk))) {
      const ratio = Math.min(tk.length, sk.length) / Math.max(tk.length, sk.length);
      best = Math.max(best, 0.8 + 0.14 * ratio);
      continue;
    }
    const sTokens = new Set(sk.split(" ").filter(Boolean));
    if (tTokens.size && sTokens.size) {
      let inter = 0;
      for (const tok of tTokens) if (sTokens.has(tok)) inter++;
      if (inter > 0) {
        const union = tTokens.size + sTokens.size - inter;
        best = Math.max(best, 0.55 * (inter / union) + 0.45 * (inter / tTokens.size));
      }
    }
    if (tk.length >= 3 && sk.length >= 3) {
      const tb = bigrams(tk);
      const sb = bigrams(sk);
      let inter = 0;
      for (const b of tb) if (sb.has(b)) inter++;
      if (inter > 0) {
        best = Math.max(best, ((2 * inter) / (tb.size + sb.size)) * 0.92);
      }
    }
  }
  return best;
}

export type MatchableTrack = {
  id: string;
  discNumber: number;
  trackNumber: number;
  title: string;
};

/**
 * Returns a map from segment index -> matched DB track ID (1-to-1 greedy best match).
 */
export function fuzzyMatchSegmentsToTracks(
  segmentTitles: readonly string[],
  tracks: readonly MatchableTrack[],
): Record<number, string> {
  if (!segmentTitles.length || !tracks.length) return {};

  const scored: Array<{ score: number; segIdx: number; trackIdx: number }> = [];
  for (let sIdx = 0; sIdx < segmentTitles.length; sIdx++) {
    for (let tIdx = 0; tIdx < tracks.length; tIdx++) {
      const base = fuzzyTitleScore(tracks[tIdx].title, segmentTitles[sIdx]);
      if (base >= 0.55) {
        const bonus = sIdx === tIdx ? 0.04 : 0;
        scored.push({ score: base + bonus, segIdx: sIdx, trackIdx: tIdx });
      }
    }
  }
  scored.sort((a, b) => b.score - a.score);

  const result: Record<number, string> = {};
  const usedSegs = new Set<number>();
  const usedTracks = new Set<number>();
  for (const { segIdx, trackIdx } of scored) {
    if (usedSegs.has(segIdx) || usedTracks.has(trackIdx)) continue;
    usedSegs.add(segIdx);
    usedTracks.add(trackIdx);
    result[segIdx] = tracks[trackIdx].id;
  }

  if (segmentTitles.length === tracks.length && usedSegs.size < tracks.length) {
    for (let i = 0; i < tracks.length; i++) {
      if (!usedSegs.has(i) && !usedTracks.has(i)) {
        result[i] = tracks[i].id;
      }
    }
  }
  return result;
}
