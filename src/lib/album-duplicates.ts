import { createHash } from "node:crypto";

import {
  baseAlbumTitle, duplicateMatch, editionCredits,
  normalizeArtistName, normalizeBaseAlbumTitle, normalizeExactTitle, sameAlbumCredits, sameArtist, type DuplicateEditionIdentity,
} from "@/lib/album-identity";

type Edition = DuplicateEditionIdentity & { id: string };
export type MatchReason = "mbid" | "title" | "both";

const reason = (byMbid: boolean, byTitle: boolean): MatchReason => byMbid && byTitle ? "both" : byMbid ? "mbid" : "title";

export function groupDuplicateEditions<T extends Edition>(input: readonly T[]) {
  const editions = [...input].sort((a, b) => a.id.localeCompare(b.id));
  const parents = editions.map((_, index) => index);
  const rosters = editions.map((edition) => {
    const credits = editionCredits(edition);
    return credits.length ? [credits] : [];
  });
  const matchedKeys = editions.map(() => new Set<string>());
  const byBase = new Map<string, number[]>();
  const byMbid = new Map<string, number[]>();

  function find(index: number): number {
    while (parents[index] !== index) {
      parents[index] = parents[parents[index]];
      index = parents[index];
    }
    return index;
  }

  for (const [index, edition] of editions.entries()) {
    const base = normalizeBaseAlbumTitle(edition.title);
    const mbid = normalizeExactTitle(edition.mbid ?? "");
    const sameBase = base ? byBase.get(base) ?? [] : [];
    const sameMbid = mbid ? byMbid.get(mbid) ?? [] : [];
    for (const other of new Set([...sameMbid, ...sameBase])) {
      const { byMbid, byTitle } = duplicateMatch(edition, editions[other]);
      if (!byMbid && !byTitle) continue;
      const a = find(other);
      const b = find(index);
      if (a !== b) {
        if (rosters[a].some((left) => rosters[b].some((right) => !sameAlbumCredits(left, right)))) continue;
        parents[b] = a;
        rosters[a].push(...rosters[b]);
      }
      if (byMbid) {
        matchedKeys[index].add(`mbid:${mbid}`);
        matchedKeys[other].add(`mbid:${mbid}`);
      }
      if (byTitle) {
        for (const left of editionCredits(edition)) {
          for (const right of editionCredits(editions[other])) {
            if (!sameArtist(left, right)) continue;
            const id = left.artistSpotifyId ?? right.artistSpotifyId;
            const artist = id ? `spotify:${id}` : normalizeArtistName(left.artistName ?? "");
            const key = `title:${JSON.stringify([artist, base])}`;
            matchedKeys[index].add(key);
            matchedKeys[other].add(key);
          }
        }
      }
    }
    if (base) byBase.set(base, [...sameBase, index]);
    if (mbid) byMbid.set(mbid, [...sameMbid, index]);
  }

  const members = Map.groupBy(editions.map((_, index) => index).filter((index) => matchedKeys[index].size), find);
  const groups = Array.from(members.values(), (indices) => {
    const keys = indices.flatMap((index) => [...matchedKeys[index]]).sort();
    const matchReason = reason(keys[0].startsWith("mbid:"), keys.at(-1)!.startsWith("title:"));
    const editionsInGroup = indices.map((index) => ({
      ...editions[index],
      matchReason: reason([...matchedKeys[index]].some((key) => key.startsWith("mbid:")),
        [...matchedKeys[index]].some((key) => key.startsWith("title:"))),
    })).sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
    const displayEdition = editionsInGroup.find((edition) => edition.matchReason !== "mbid") ?? editionsInGroup[0];
    return {
      key: keys[0], matchReason, title: baseAlbumTitle(displayEdition.title), artistName: displayEdition.artistName,
      albumIds: editionsInGroup.map(({ id }) => id).sort(), editions: editionsInGroup,
    };
  });

  return groups.map(({ key, ...group }) => {
    const credits = group.editions.flatMap(editionCredits);
    const knownNames = new Set(credits.filter(({ artistSpotifyId }) => artistSpotifyId).map(({ artistName }) => normalizeArtistName(artistName ?? "")));
    const roster = credits.flatMap(({ artistName, artistSpotifyId }) => {
      if (artistSpotifyId) return [`spotify:${artistSpotifyId}`];
      const name = normalizeArtistName(artistName ?? "");
      return name && !knownNames.has(name) ? [`name:${name}`] : [];
    });
    const identity = JSON.stringify([key, [...new Set(roster)].sort()]);
    return { ...group, groupKey: createHash("sha256").update(identity).digest("hex") };
  }).sort((a, b) => (a.artistName ?? "").localeCompare(b.artistName ?? "") ||
    a.title.localeCompare(b.title) || a.groupKey.localeCompare(b.groupKey));
}
