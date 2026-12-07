const editionLabel = /^(?:(?:super |ultra )?deluxe(?: edition| version)?|expanded(?: edition| version)?|(?:\d{4} )?remaster(?:ed)?(?: (?:edition|version|\d{4}))?|(?:\d+(?:st|nd|rd|th) )?anniversary(?: edition| version| remaster)?|(?:with )?bonus tracks?(?: edition| version)?|explicit(?: edition| version)?|(?:the )?complete(?: edition| version)?|special edition|standard edition)$/i;
const wrappedSuffix = /\s*(?:\(([^()]*)\)|\[([^\[\]]*)\])$/;
const editionSeparator = /\s*[-\u2010-\u2015\u2212]\s*|:\s+/g;
const remasterYear = /(\bremaster(?:ed)?(?: (?:edition|version))?)([)\]]?)\s*(?:\(\d{4}\)|\[\d{4}\])(?=[)\]]?$)/i;

function cleanText(value: string) {
  return value.replaceAll("\0", "").replace(/\p{Cf}/gu, "").normalize("NFKC").trim().replace(/\s+/g, " ");
}

export function normalizeExactTitle(value: string) {
  return cleanText(value)
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s*[-\u2010-\u2015\u2212]\s*/g, "-")
    .toLowerCase();
}

export function baseAlbumTitle(title: string) {
  let base = cleanText(title);
  for (;;) {
    const candidate = base.replace(remasterYear, "$1$2");
    const wrapped = wrappedSuffix.exec(candidate);
    const separator = [...candidate.matchAll(editionSeparator)].at(-1);
    const label = wrapped?.[1] ?? wrapped?.[2] ?? (separator && candidate.slice(separator.index + separator[0].length));
    const trailingPlus = /(?<!\+)\+$/.test(base);
    if (!trailingPlus && (!label || !editionLabel.test(label.trim()))) return base;
    const next = base.slice(0, trailingPlus ? -1 : wrapped?.index ?? separator?.index).trim();
    if (!next || next === base) return base;
    base = next;
  }
}

export function normalizeBaseAlbumTitle(title: string) {
  return normalizeExactTitle(baseAlbumTitle(title));
}

export function normalizeArtistName(name: string) {
  // Both spellings occur in imported credits for A$AP Rocky and the rest of the collective.
  return normalizeExactTitle(name).replace(/^a\$ap\b/, "asap");
}

export type ArtistIdentity = { artistName: string | null; artistSpotifyId: string | null };

export function sameArtist(a: ArtistIdentity, b: ArtistIdentity) {
  if (a.artistSpotifyId && b.artistSpotifyId) return a.artistSpotifyId === b.artistSpotifyId;
  const name = normalizeArtistName(a.artistName ?? "");
  return Boolean(name && name === normalizeArtistName(b.artistName ?? ""));
}

export function conflictingArtistIds(a: readonly ArtistIdentity[], b: readonly ArtistIdentity[]) {
  return a.some((left) => {
    const name = normalizeArtistName(left.artistName ?? "");
    return Boolean(left.artistSpotifyId && name && b.some((right) => right.artistSpotifyId &&
      left.artistSpotifyId !== right.artistSpotifyId && name === normalizeArtistName(right.artistName ?? "")));
  });
}

export function sameAlbumCredits(a: readonly ArtistIdentity[], b: readonly ArtistIdentity[]) {
  if (!a.length || a.length !== b.length) return false;
  const matched = new Map<number, ArtistIdentity>();

  // Equal-sized rosters must match one-to-one, independent of credit order.
  function match(credit: ArtistIdentity, seen: Set<number>): boolean {
    for (const [index, candidate] of b.entries()) {
      if (seen.has(index) || !sameArtist(credit, candidate)) continue;
      seen.add(index);
      const previous = matched.get(index);
      if (!previous || match(previous, seen)) {
        matched.set(index, credit);
        return true;
      }
    }
    return false;
  }

  return a.every((credit) => match(credit, new Set()));
}

export function compatibleReleaseGroupCredits(a: readonly ArtistIdentity[], b: readonly ArtistIdentity[]) {
  return !a.length || !b.length || sameAlbumCredits(a, b);
}

export function spotifyAlbumCredits(artists: readonly { name: string; id: string | null }[]) {
  return artists.map(({ name, id }) => ({ artistName: name, artistSpotifyId: id?.replaceAll("\0", "") || null }));
}

export function spotifyReleaseYear(date: string | null | undefined) {
  return date && /^\d{4}(?:-|$)/.test(date) ? Number(date.slice(0, 4)) || null : null;
}

export type EditionMetadata = { totalTracks?: number | null; releaseYear?: number | null };

export function conflictingEditionMetadata(a: EditionMetadata, b: EditionMetadata) {
  return Boolean(a.totalTracks && a.totalTracks > 0 && b.totalTracks && b.totalTracks > 0 && a.totalTracks !== b.totalTracks) ||
    Boolean(a.releaseYear && b.releaseYear && Math.abs(a.releaseYear - b.releaseYear) > 1);
}

export type DuplicateEditionIdentity = EditionMetadata & { title: string; artistName: string | null; mbid: string | null;
  artistSpotifyId?: string | null; primaryCredits?: readonly ArtistIdentity[] };

export function editionCredits(edition: DuplicateEditionIdentity) {
  return edition.primaryCredits ?? (edition.artistName || edition.artistSpotifyId
    ? [{ artistName: edition.artistName, artistSpotifyId: edition.artistSpotifyId ?? null }] : []);
}

export function duplicateMatch(a: DuplicateEditionIdentity, b: DuplicateEditionIdentity) {
  const left = editionCredits(a);
  const right = editionCredits(b);
  const compatible = sameAlbumCredits(left, right);
  const mbid = normalizeExactTitle(a.mbid ?? "");
  const base = normalizeBaseAlbumTitle(a.title);
  return {
    byMbid: Boolean(mbid && mbid === normalizeExactTitle(b.mbid ?? "") && (compatible || !left.length || !right.length)),
    byTitle: Boolean(compatible && base && base === normalizeBaseAlbumTitle(b.title)),
  };
}

export function mergeCompatibility(a: DuplicateEditionIdentity, b: DuplicateEditionIdentity) {
  const { byMbid, byTitle } = duplicateMatch(a, b);
  if (byMbid) return "match";
  if (!byTitle) return "unmatched";
  const distinctEditionTitles = normalizeExactTitle(a.title) !== normalizeExactTitle(b.title);
  return !distinctEditionTitles && conflictingEditionMetadata(a, b) ? "metadata_conflict" : "match";
}
