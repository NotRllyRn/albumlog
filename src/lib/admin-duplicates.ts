import { and, asc, eq, inArray, like, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { z } from "zod";

import { getDatabase } from "@/db";
import { albumGenres, albums, appSettings, inProgressTracks, likes, listItems, listenEvents } from "@/db/schema";
import { deleteAlbumInTransaction } from "@/lib/admin-cms";
import { editionCredits, mergeCompatibility, sameAlbumCredits } from "@/lib/album-identity";
import { CmsError } from "@/lib/cms-api";
import { getDuplicateSnapshot, getIgnoredDuplicateGroups, ignoredDuplicateGroupsKey } from "@/lib/duplicate-editions";
import type { Transaction } from "@/lib/enrichment/catalog";
import { getLikedUnloggedReport } from "@/lib/liked-unlogged";
import { queueMetadataVectorJobs } from "@/lib/metadata-vec";
import { getIgnoredLibrarySpotifyIds, ignoredLibrarySpotifyIdsKey, lockSpotifyCatalog, recordMergedSpotifyAlbumAliases } from "@/lib/spotify-catalog";
import { aliasedTrackPattern } from "@/lib/spotify-progress";

const albumId = z.guid().toLowerCase();
const albumIds = z.array(albumId).min(1).max(1000)
  .refine((ids) => new Set(ids).size === ids.length, "Choose each edition only once.");
const groupKey = z.string().min(1).max(128);
const mergeInput = z.strictObject({ action: z.literal("merge"), targetId: albumId, sourceIds: albumIds })
  .refine(({ targetId, sourceIds }) => !sourceIds.includes(targetId), "The edition to keep cannot also be a source.");
export const duplicateActionInput = z.discriminatedUnion("action", [
  mergeInput,
  z.strictObject({ action: z.literal("delete"), albumIds }),
  z.strictObject({ action: z.literal("ignore"), groupKey, albumIds: albumIds.min(2) }),
  z.strictObject({ action: z.literal("unignore"), groupKey, ignoreId: groupKey.optional() }),
]);
export type DuplicateAction = z.infer<typeof duplicateActionInput>;

async function readReview(tx: Transaction) {
  const { editions, groups, ignored } = await getDuplicateSnapshot(tx);
  const liked = await getLikedUnloggedReport(tx);
  const albumsById = new Map(editions.map((edition) => [edition.id, edition]));
  const ignoredById = new Map(groups.flatMap(({ ignored, ...group }) => ignored ? [[ignored.ignoreId, group] as const] : []));
  return {
    groups: groups.flatMap(({ ignored, ...group }) => ignored ? [] : [group]),
    likedMatches: liked.items.filter(({ potentialDuplicates }) => potentialDuplicates.length)
      .map(({ spotifyId, title, artistNames, coverUrl, releaseDate, totalTracks, likedTracks, potentialDuplicates }) => ({
        spotifyId, title, artistNames, coverUrl, releaseDate, totalTracks, likedTrackCount: likedTracks.length, potentialDuplicates,
      })),
    ignoredGroups: ignored.map((entry) => {
      const current = ignoredById.get(entry.ignoreId);
      const editions = current?.editions ?? entry.albumIds.flatMap((id) => {
        const edition = albumsById.get(id);
        return edition ? [{ ...edition, matchReason: null }] : [];
      });
      return {
        ...entry, editions,
        matchReason: current?.matchReason ?? null,
        title: current?.title ?? editions[0]?.title ?? "Unavailable editions",
        artistName: current?.artistName ?? editions[0]?.artistName ?? null,
      };
    }),
  };
}

export type DuplicateReview = Awaited<ReturnType<typeof readReview>>;

export function getDuplicateReview() {
  return getDatabase().db.transaction(readReview, { isolationLevel: "repeatable read", accessMode: "read only" });
}

async function mergeEditionData(tx: Transaction, targetId: string, sourceIds: string[]) {
  await tx.update(listenEvents).set({ albumId: targetId }).where(inArray(listenEvents.albumId, sourceIds));
  // Preserve the keeper's own spin. Removed editions lose their progress on deletion.
  await tx.delete(inProgressTracks).where(and(eq(inProgressTracks.albumId, targetId), like(inProgressTracks.trackSpotifyId, aliasedTrackPattern)));

  // Keep an existing target entry in each list. Otherwise move the first source entry in list order.
  await tx.execute(sql`
    update ${listItems} set album_id = ${targetId}
    where id in (
      select distinct on (source.list_id) source.id
      from ${listItems} as source
      where ${inArray(sql`source.album_id`, sourceIds)}
        and not exists (
          select 1 from ${listItems} as target
          where target.list_id = source.list_id and target.album_id = ${targetId}
        )
      order by source.list_id, source.position, source.id
    )
  `);

  await tx.execute(sql`
    insert into ${albumGenres} (album_id, genre_id, weight, source)
    select distinct on (genre_id) ${targetId}::uuid, genre_id, weight, source
    from ${albumGenres} where ${inArray(albumGenres.albumId, sourceIds)}
    order by genre_id, weight desc, album_id
    on conflict (album_id, genre_id) do update
    set weight = excluded.weight, source = excluded.source
    where ${albumGenres.weight} < excluded.weight
  `);

  await tx.execute(sql`
    update ${likes} set album_id = ${targetId}
    where id in (
      select distinct on (source.visitor_hash) source.id
      from ${likes} as source
      where ${inArray(sql`source.album_id`, sourceIds)}
        and not exists (
          select 1 from ${likes} as target
          where target.album_id = ${targetId} and target.visitor_hash = source.visitor_hash
        )
      order by source.visitor_hash, source.created_at, source.id
    )
  `);

  await tx.execute(sql`
    update ${albums} set
      listen_count = history.listen_count,
      first_listened_at = least(history.first_listened_at, events.first_listened_at),
      last_listened_at = greatest(history.last_listened_at, events.last_listened_at),
      updated_at = now()
    from (
      select sum(listen_count) as listen_count, min(first_listened_at) as first_listened_at,
        max(last_listened_at) as last_listened_at
      from ${albums} where ${inArray(albums.id, [targetId, ...sourceIds])}
    ) as history, (
      select min(listened_at) as first_listened_at, max(listened_at) as last_listened_at
      from ${listenEvents} where ${eq(listenEvents.albumId, targetId)}
    ) as events
    where ${eq(albums.id, targetId)}
  `);
  await queueMetadataVectorJobs(tx, tx.select({ id: albums.id }).from(albums).where(eq(albums.id, targetId)));
}

export function applyDuplicateAction(action: DuplicateAction) {
  return getDatabase().db.transaction(async (tx) => {
    // Serialize duplicate actions so each one validates against the latest groups and ignore list.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${ignoredDuplicateGroupsKey}))`);
    if (action.action === "unignore") {
      const ignored = await getIgnoredDuplicateGroups(tx);
      const matching = ignored.filter((entry) => entry.groupKey === action.groupKey && (!action.ignoreId || entry.ignoreId === action.ignoreId));
      if (matching.length > 1) throw new CmsError("Several ignored groups share this key. Refresh and try again.", 409);
      await tx.update(appSettings).set({
        value: ignored.filter((entry) => entry.ignoreId !== matching[0]?.ignoreId), updatedAt: new Date(),
      }).where(eq(appSettings.key, ignoredDuplicateGroupsKey));
      return readReview(tx);
    }

    if (action.action !== "ignore") await lockSpotifyCatalog(tx);
    const ids = action.action === "merge" ? [action.targetId, ...action.sourceIds] : action.albumIds;
    const selected = await tx.select({ id: albums.id, status: albums.status, spotifyId: albums.spotifyId }).from(albums)
      .where(inArray(albums.id, ids)).orderBy(asc(albums.id)).for("update");
    if (selected.length !== ids.length) throw new CmsError("The selected editions changed. Refresh and try again.", 409);

    const { groups, ignored } = await getDuplicateSnapshot(tx);
    const group = groups.find(({ albumIds }) => {
      const members = new Set(albumIds);
      return ids.every((id) => members.has(id));
    });
    if (!group || group.ignored) {
      throw new CmsError("Select editions from one current duplicate group. Refresh and try again.", 409);
    }

    if (action.action === "ignore") {
      if (group.groupKey !== action.groupKey || group.albumIds.length !== ids.length) {
        throw new CmsError("The duplicate group changed. Refresh and try again.", 409);
      }
      const value = [...ignored, { ignoreId: randomUUID(), groupKey: group.groupKey, albumIds: group.albumIds, ignoredAt: new Date().toISOString() }];
      await tx.insert(appSettings).values({ key: ignoredDuplicateGroupsKey, value }).onConflictDoUpdate({
        target: appSettings.key, set: { value, updatedAt: new Date() },
      });
    } else {
      const target = action.action === "merge" ? selected.find(({ id }) => id === action.targetId) : undefined;
      const removed = selected.filter(({ id }) => id !== target?.id);
      if (action.action === "merge") {
        if (target?.status === "listen_to" && removed.some(({ status }) => status !== "listen_to")) {
          throw new CmsError("Keep a logged edition when merging it with a Listen-to entry.", 409);
        }
        const keeper = group.editions.find(({ id }) => id === action.targetId)!;
        const sources = group.editions.filter(({ id }) => action.sourceIds.includes(id));
        const rosters = [keeper, ...sources].map(editionCredits).filter((credits) => credits.length);
        if (rosters.some((left, index) => rosters.slice(index + 1).some((right) => !sameAlbumCredits(left, right)))) {
          throw new CmsError("All credited editions must have matching primary artists to merge.", 409);
        }
        for (const source of sources) {
          const compatibility = mergeCompatibility(keeper, source);
          if (compatibility === "unmatched") {
            throw new CmsError("Each source must match the kept edition by artist and title or MusicBrainz.", 409);
          }
          if (compatibility === "metadata_conflict") {
            throw new CmsError("Same-title releases with different track counts or release years need a shared MusicBrainz release group to merge.", 409);
          }
        }
        await mergeEditionData(tx, action.targetId, action.sourceIds);
        await recordMergedSpotifyAlbumAliases(tx, keeper, sources);
      }
      for (const { id } of removed) await deleteAlbumInTransaction(tx, id);

      const removedSpotifyIds = removed.flatMap(({ spotifyId }) => spotifyId ? [spotifyId] : []);
      if (removedSpotifyIds.length > 0) {
        const ignored = await getIgnoredLibrarySpotifyIds(tx);
        const value = [...new Set([...ignored, ...removedSpotifyIds])];
        await tx.insert(appSettings).values({ key: ignoredLibrarySpotifyIdsKey, value }).onConflictDoUpdate({
          target: appSettings.key, set: { value, updatedAt: new Date() },
        });
      }
    }
    return readReview(tx);
  });
}
