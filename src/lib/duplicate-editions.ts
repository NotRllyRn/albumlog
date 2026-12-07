import { eq } from "drizzle-orm";
import { createHash } from "node:crypto";
import { z } from "zod";

import { albums, appSettings } from "@/db/schema";
import { groupDuplicateEditions } from "@/lib/album-duplicates";
import { mergeCompatibility } from "@/lib/album-identity";
import { primaryCredits, readCatalogCredits, type Transaction } from "@/lib/enrichment/catalog";

export const ignoredDuplicateGroupsKey = "ignored_duplicate_groups";
const ignoredGroup = z.object({
  ignoreId: z.string().min(1).max(128).optional(),
  groupKey: z.string(),
  albumIds: z.array(z.string()),
  ignoredAt: z.iso.datetime(),
});

export async function getIgnoredDuplicateGroups(db: Transaction) {
  const [row] = await db.select({ value: appSettings.value }).from(appSettings)
    .where(eq(appSettings.key, ignoredDuplicateGroupsKey));
  if (!Array.isArray(row?.value)) return [];
  const entries = row.value.flatMap((entry) => {
    const result = ignoredGroup.safeParse(entry);
    if (!result.success) return [];
    const { groupKey, albumIds, ignoredAt, ignoreId } = result.data;
    const identity = JSON.stringify([groupKey, [...new Set(albumIds)].sort()]);
    return [{ groupKey, albumIds, ignoredAt, ignoreId: ignoreId ?? createHash("sha256").update(identity).digest("hex") }];
  });
  return [...new Map(entries.map((entry) => [entry.ignoreId, entry])).values()];
}

async function getDuplicateEditions(db: Transaction) {
  const credits = await readCatalogCredits(db);
  const rows = await db.select({
    id: albums.id, slug: albums.slug, title: albums.title,
    status: albums.status, hidden: albums.hidden, rating: albums.rating, totalTracks: albums.totalTracks,
    listenCount: albums.listenCount, releaseYear: albums.releaseYear, coverPath: albums.coverPath,
    coverUrl: albums.coverUrl, mbid: albums.mbid, spotifyId: albums.spotifyId,
  }).from(albums);
  return rows.map((row) => {
    const primary = primaryCredits(credits.get(row.id) ?? []);
    return { ...row, artistName: primary[0]?.artistName ?? null, primaryCredits: primary };
  });
}

export async function getDuplicateSnapshot(db: Transaction) {
  const editions = await getDuplicateEditions(db);
  const ignored = await getIgnoredDuplicateGroups(db);
  const current = groupDuplicateEditions(editions);
  const candidates = current.flatMap(({ groupKey, albumIds }) => {
    const members = new Set(albumIds);
    return ignored.flatMap((entry) => {
      const overlap = new Set(entry.albumIds.filter((id) => members.has(id))).size;
      const sameKey = groupKey === entry.groupKey;
      return overlap >= 2 || (sameKey && overlap === 1) ? [{ groupKey, entry, overlap, sameKey }] : [];
    });
  }).sort((a, b) => Number(b.sameKey) - Number(a.sameKey) || b.overlap - a.overlap);
  const byGroupKey = new Map<string, (typeof ignored)[number]>();
  const assigned = new Set<string>();
  for (const { groupKey, entry } of candidates) {
    if (byGroupKey.has(groupKey) || assigned.has(entry.ignoreId)) continue;
    byGroupKey.set(groupKey, entry);
    assigned.add(entry.ignoreId);
  }
  const groups = current.map((group) => ({ ...group, ignored: byGroupKey.get(group.groupKey) }));
  return { editions, ignored, groups };
}

type Edition = Awaited<ReturnType<typeof getDuplicateEditions>>[number];
const loggedStatusOrder = { reviewed: 0, pending_review: 1, in_progress: 2 } as const;
type LoggedEdition = Pick<Edition, "slug" | "title" | "releaseYear"> & { status: keyof typeof loggedStatusOrder };

export async function getLinkedEditions(db: Transaction) {
  const { groups } = await getDuplicateSnapshot(db);
  const byQueuedId = new Map<string, LoggedEdition & { count: number }>();
  const linkedLoggedIds = new Set<string>();
  for (const group of groups) {
    if (group.ignored) continue;
    const visible = group.editions.filter(({ hidden }) => !hidden);
    const queued = visible.filter(({ status }) => status === "listen_to");
    if (!queued.length) continue;
    const logged = visible.filter((edition): edition is typeof edition & LoggedEdition => edition.status !== "listen_to")
      .sort((a, b) => loggedStatusOrder[a.status] - loggedStatusOrder[b.status] || b.listenCount - a.listenCount);
    for (const edition of queued) {
      const matches = logged.filter((candidate) => mergeCompatibility(edition, candidate) === "match");
      if (!matches.length) continue;
      for (const { id } of matches) linkedLoggedIds.add(id);
      const { slug, title, status, releaseYear } = matches[0];
      byQueuedId.set(edition.id, { slug, title, status, releaseYear, count: matches.length });
    }
  }
  return { byQueuedId, linkedLoggedIds };
}
