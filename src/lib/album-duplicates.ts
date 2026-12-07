import { createHash } from "node:crypto";

type Edition = { id: string; title: string; artistName: string | null; mbid: string | null };
export type MatchReason = "mbid" | "title" | "both";

const editionLabel = /^(?:(?:super |ultra )?deluxe(?: edition| version)?|expanded(?: edition| version)?|(?:\d{4} )?remaster(?:ed)?(?: (?:edition|version|\d{4}))?|(?:\d+(?:st|nd|rd|th) )?anniversary(?: edition| version| remaster)?|bonus tracks?(?: edition| version)?|(?:the )?complete(?: edition| version)?|special edition|standard edition)$/i;
const wrappedSuffix = /\s*(?:\(([^()]*)\)|\[([^\]]*)\])$/;
const normalize = (value: string) => value.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();

function baseTitle(title: string): string {
  let base = title.normalize("NFKC").trim().replace(/\s+/g, " ");
  for (;;) {
    const wrapped = wrappedSuffix.exec(base);
    const separated = [...base.matchAll(/\s+-\s+|\s*[–—]\s*|:\s+/g)].at(-1);
    const label = wrapped?.[1] ?? wrapped?.[2] ??
      (separated && base.slice(separated.index + separated[0].length));
    const plus = /(?<!\+)\+$/.test(base);
    if (!plus && (!label || !editionLabel.test(label.trim()))) return base;
    const end = plus ? base.length - 1 : wrapped?.index ?? separated?.index;
    const next = base.slice(0, end).trim();
    if (!next || next === base) return base;
    base = next;
  }
}

export function normalizeBaseAlbumTitle(title: string): string {
  return normalize(baseTitle(title));
}

export function groupDuplicateEditions<T extends Edition>(editions: readonly T[]) {
  const parents = editions.map((_, index) => index);
  const sizes = editions.map(() => 1);
  const firstByIdentity = new Map<string, number>();
  const matchedIdentities = new Set<string>();

  function find(index: number): number {
    while (parents[index] !== index) {
      parents[index] = parents[parents[index]];
      index = parents[index];
    }
    return index;
  }

  function match(identity: string, index: number) {
    const first = firstByIdentity.get(identity);
    if (first === undefined) {
      firstByIdentity.set(identity, index);
      return;
    }
    matchedIdentities.add(identity);
    const a = find(first);
    const b = find(index);
    if (a === b) return;
    const [root, child] = sizes[a] >= sizes[b] ? [a, b] : [b, a];
    parents[child] = root;
    sizes[root] += sizes[child];
  }

  const identities = editions.map(({ artistName, title, mbid }, index) => {
    const artist = normalize(artistName ?? "");
    const base = normalizeBaseAlbumTitle(title);
    const mbidKey = mbid?.trim() ? `mbid:${normalize(mbid)}` : "";
    const titleKey = artist && base ? `title:${JSON.stringify([artist, base])}` : "";
    if (mbidKey) match(mbidKey, index);
    if (titleKey) match(titleKey, index);
    return { mbidKey, titleKey };
  });

  const reason = (byMbid: boolean, byTitle: boolean): MatchReason => byMbid && byTitle ? "both" : byMbid ? "mbid" : "title";
  const identitiesByGroup = Map.groupBy(matchedIdentities, (key) => find(firstByIdentity.get(key)!));
  const editionsByGroup = new Map<number, (T & { matchReason: MatchReason })[]>();
  editions.forEach((edition, index) => {
    const root = find(index);
    if (sizes[root] < 2) return;
    const members = editionsByGroup.get(root);
    const { mbidKey, titleKey } = identities[index];
    const matched = { ...edition, matchReason: reason(matchedIdentities.has(mbidKey), matchedIdentities.has(titleKey)) };
    if (members) members.push(matched);
    else editionsByGroup.set(root, [matched]);
  });

  return Array.from(editionsByGroup, ([root, members]) => {
    const keys = identitiesByGroup.get(root)!.sort();
    const matchReason = reason(keys[0].startsWith("mbid:"), keys.at(-1)!.startsWith("title:"));
    const editions = members.sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
    const displayEdition = editions.find((edition) => edition.matchReason !== "mbid") ?? editions[0];
    const groupKey = createHash("sha256").update(keys[0]).digest("hex");
    return {
      groupKey, matchReason, title: baseTitle(displayEdition.title), artistName: displayEdition.artistName,
      albumIds: editions.map(({ id }) => id).sort(), editions,
    };
  }).sort((a, b) => (a.artistName ?? "").localeCompare(b.artistName ?? "") ||
    a.title.localeCompare(b.title) || a.groupKey.localeCompare(b.groupKey));
}
