import { asc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import { getDatabase } from "@/db";
import { albumGenres, albums, appSettings, likes, listItems, listenEvents } from "@/db/schema";
import { deleteAlbumInTransaction } from "@/lib/admin-cms";
import { CmsError } from "@/lib/cms-api";
import { getDuplicateSnapshot, getIgnoredDuplicateGroups, ignoredDuplicateGroupsKey } from "@/lib/duplicate-editions";
import type { Transaction } from "@/lib/enrichment/catalog";
import { queueMetadataVectorJobs } from "@/lib/metadata-vec";
import { ignoredLibrarySpotifyIdsKey } from "@/lib/tracker";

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
  z.strictObject({ action: z.literal("unignore"), groupKey }),
]);
export type DuplicateAction = z.infer<typeof duplicateActionInput>;

async function readReview(tx: Transaction) {
  const { editions, groups, ignored } = await getDuplicateSnapshot(tx);
  const albumsById = new Map(editions.map((edition) => [edition.id, edition]));
  const ignoredByKey = new Map(groups.flatMap(({ ignored, ...group }) => ignored ? [[ignored.groupKey, group] as const] : []));
  return {
    groups: groups.flatMap(({ ignored, ...group }) => ignored ? [] : [group]),
    ignoredGroups: ignored.map((entry) => {
      const current = ignoredByKey.get(entry.groupKey);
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
      await tx.update(appSettings).set({
        value: ignored.filter((entry) => entry.groupKey !== action.groupKey), updatedAt: new Date(),
      }).where(eq(appSettings.key, ignoredDuplicateGroupsKey));
      return readReview(tx);
    }

    const ids = action.action === "merge" ? [action.targetId, ...action.sourceIds] : action.albumIds;
    const selected = await tx.select({ id: albums.id }).from(albums)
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
      const value = [...ignored, { groupKey: group.groupKey, albumIds: group.albumIds, ignoredAt: new Date().toISOString() }];
      await tx.insert(appSettings).values({ key: ignoredDuplicateGroupsKey, value }).onConflictDoUpdate({
        target: appSettings.key, set: { value, updatedAt: new Date() },
      });
    } else {
      const removedIds = action.action === "merge" ? action.sourceIds : action.albumIds;
      const removedSpotifyIds = (await tx.select({ spotifyId: albums.spotifyId }).from(albums)
        .where(inArray(albums.id, removedIds)))
        .map(({ spotifyId }) => spotifyId)
        .filter((spotifyId): spotifyId is string => typeof spotifyId === "string" && spotifyId.length > 0);
      if (action.action === "merge") await mergeEditionData(tx, action.targetId, action.sourceIds);
      for (const id of removedIds) {
        await deleteAlbumInTransaction(tx, id);
      }
      if (removedSpotifyIds.length > 0) {
        const [existingIgnored] = await tx.select({ value: appSettings.value }).from(appSettings)
          .where(eq(appSettings.key, ignoredLibrarySpotifyIdsKey));
        const merged = Array.from(new Set([
          ...(Array.isArray(existingIgnored?.value)
            ? existingIgnored.value.filter((item): item is string => typeof item === "string")
            : []),
          ...removedSpotifyIds,
        ]));
        await tx.insert(appSettings).values({ key: ignoredLibrarySpotifyIdsKey, value: merged }).onConflictDoUpdate({
          target: appSettings.key, set: { value: merged, updatedAt: new Date() },
        });
      }
    }
    return readReview(tx);
  });
}
