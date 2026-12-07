import { asc, eq, sql } from "drizzle-orm";
import { z } from "zod";

import { albumArtists, albums, appSettings, artists } from "@/db/schema";
import { groupDuplicateEditions } from "@/lib/album-duplicates";
import type { Transaction } from "@/lib/enrichment/catalog";

export const ignoredDuplicateGroupsKey = "ignored_duplicate_groups";
const ignoredGroup = z.object({
  groupKey: z.string(),
  albumIds: z.array(z.string()),
  ignoredAt: z.iso.datetime(),
});

export async function getIgnoredDuplicateGroups(db: Transaction) {
  const [row] = await db.select({ value: appSettings.value }).from(appSettings)
    .where(eq(appSettings.key, ignoredDuplicateGroupsKey));
  if (!Array.isArray(row?.value)) return [];
  return row.value.flatMap((entry) => {
    const result = ignoredGroup.safeParse(entry);
    return result.success ? [result.data] : [];
  });
}

function getDuplicateEditions(db: Transaction) {
  const primary = db.select({ name: artists.name }).from(albumArtists)
    .innerJoin(artists, eq(albumArtists.artistId, artists.id))
    .where(eq(albumArtists.albumId, albums.id))
    .orderBy(sql`(${albumArtists.role} = 'primary') desc`, asc(albumArtists.position), asc(artists.id))
    .limit(1).as("primary_artist");

  return db.select({
    id: albums.id, slug: albums.slug, title: albums.title, artistName: primary.name,
    status: albums.status, hidden: albums.hidden, rating: albums.rating, totalTracks: albums.totalTracks,
    listenCount: albums.listenCount, releaseYear: albums.releaseYear, coverPath: albums.coverPath,
    coverUrl: albums.coverUrl, mbid: albums.mbid, spotifyId: albums.spotifyId,
  }).from(albums).leftJoinLateral(primary, sql`true`);
}

export async function getDuplicateSnapshot(db: Transaction) {
  const editions = await getDuplicateEditions(db);
  const ignored = await getIgnoredDuplicateGroups(db);
  const byGroupKey = new Map(ignored.map((entry) => [entry.groupKey, entry]));
  const byAlbumIds = new Map(ignored.map((entry) => [JSON.stringify([...entry.albumIds].sort()), entry]));
  const groups = groupDuplicateEditions(editions).map((group) => ({
    ...group, ignored: byGroupKey.get(group.groupKey) ?? byAlbumIds.get(JSON.stringify(group.albumIds)),
  }));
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
    if (!logged.length) continue;
    for (const { id } of logged) linkedLoggedIds.add(id);
    const { slug, title, status, releaseYear } = logged[0];
    for (const { id } of queued) byQueuedId.set(id, { slug, title, status, releaseYear, count: logged.length });
  }
  return { byQueuedId, linkedLoggedIds };
}
