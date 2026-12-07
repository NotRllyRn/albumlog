import { eq, sql } from "drizzle-orm";
import { z } from "zod";

import { appSettings } from "@/db/schema";
import { editionCredits, mergeCompatibility, normalizeBaseAlbumTitle, type DuplicateEditionIdentity } from "@/lib/album-identity";
import type { Transaction } from "@/lib/enrichment/catalog";

export const ignoredLibrarySpotifyIdsKey = "ignored_library_spotify_ids";
export const mergedSpotifyAlbumAliasesKey = "merged_spotify_album_aliases";
const albumId = z.guid();
const aliasEdition = z.object({
  title: z.string(), artistName: z.string().nullable(), mbid: z.string().nullable(),
  baseTitle: z.string().optional(),
  totalTracks: z.number().nullable(), releaseYear: z.number().nullable(),
  primaryCredits: z.array(z.object({ artistName: z.string().nullable(), artistSpotifyId: z.string().nullable() })),
});
const storedAlias = z.union([
  z.object({ albumId, edition: aliasEdition, keeperBaseTitle: z.string().optional() }),
  albumId.transform((id) => ({ albumId: id, edition: null, keeperBaseTitle: undefined })),
]);
export type MergedSpotifyAlbumAlias = z.infer<typeof storedAlias>;
type AliasAlbum = DuplicateEditionIdentity & { id: string; spotifyId: string | null };

export async function getIgnoredLibrarySpotifyIds(tx: Transaction) {
  const [row] = await tx.select({ value: appSettings.value }).from(appSettings)
    .where(eq(appSettings.key, ignoredLibrarySpotifyIdsKey));
  return new Set(Array.isArray(row?.value) ? row.value.filter((id): id is string => typeof id === "string") : []);
}

export async function lockSpotifyCatalog(tx: Transaction) {
  // Serialize exact-match checks and writes with duplicate removal and ID backfill.
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('albumlog:spotify-catalog'))`);
}

export async function getMergedSpotifyAlbumAliases(tx: Transaction) {
  const [row] = await tx.select({ value: appSettings.value }).from(appSettings)
    .where(eq(appSettings.key, mergedSpotifyAlbumAliasesKey));
  const aliases = new Map<string, MergedSpotifyAlbumAlias>();
  if (row?.value && typeof row.value === "object" && !Array.isArray(row.value)) {
    for (const [spotifyId, target] of Object.entries(row.value)) {
      const parsed = storedAlias.safeParse(target);
      if (spotifyId && parsed.success) aliases.set(spotifyId, parsed.data);
    }
  }
  return aliases;
}

function ownEdition(edition: DuplicateEditionIdentity): z.infer<typeof aliasEdition> {
  const { title, artistName, mbid, totalTracks, releaseYear } = edition;
  return {
    title, artistName, mbid, totalTracks: totalTracks ?? null, releaseYear: releaseYear ?? null,
    baseTitle: normalizeBaseAlbumTitle(title),
    primaryCredits: [...editionCredits(edition)],
  };
}

function makeAlias(keeper: AliasAlbum, source: DuplicateEditionIdentity) {
  return { albumId: keeper.id, edition: ownEdition(source), keeperBaseTitle: normalizeBaseAlbumTitle(keeper.title) };
}

async function writeMergedSpotifyAlbumAliases(tx: Transaction, aliases: Map<string, MergedSpotifyAlbumAlias>) {
  const value = Object.fromEntries(Array.from(aliases, ([spotifyId, alias]) => [spotifyId, alias.edition ? alias : alias.albumId]));
  await tx.insert(appSettings).values({ key: mergedSpotifyAlbumAliasesKey, value }).onConflictDoUpdate({
    target: appSettings.key, set: { value, updatedAt: new Date() },
  });
}

export async function recordMergedSpotifyAlbumAliases(
  tx: Transaction, keeper: AliasAlbum, sources: AliasAlbum[],
) {
  const aliases = await getMergedSpotifyAlbumAliases(tx);
  const sourceIds = new Set(sources.map(({ id }) => id));
  let changed = false;
  for (const [spotifyId, alias] of aliases) {
    if (!sourceIds.has(alias.albumId)) continue;
    if (alias.edition && mergeCompatibility(alias.edition, keeper) === "match") {
      aliases.set(spotifyId, makeAlias(keeper, alias.edition));
    } else {
      // A legacy alias has no original identity to check against a different keeper.
      aliases.delete(spotifyId);
    }
    changed = true;
  }
  for (const source of sources) {
    if (!source.spotifyId) continue;
    aliases.set(source.spotifyId, makeAlias(keeper, source));
    changed = true;
  }
  if (changed) await writeMergedSpotifyAlbumAliases(tx, aliases);
}

export async function prepareSpotifyAlbumIdRestore(tx: Transaction, spotifyId: string, promotion?: {
  keeper: AliasAlbum; source: DuplicateEditionIdentity; preserveTracklist: boolean;
}) {
  const aliases = await getMergedSpotifyAlbumAliases(tx);
  const ignored = await getIgnoredLibrarySpotifyIds(tx);
  const wasAliased = aliases.delete(spotifyId);
  const wasIgnored = ignored.delete(spotifyId);
  const preferLikedEdition = Boolean(promotion && !promotion.preserveTracklist && (wasAliased || wasIgnored));

  async function apply(reassign: boolean) {
    const displacedId = reassign ? promotion?.keeper.spotifyId : null;
    if (promotion) {
      const { keeper, source } = promotion;
      if (displacedId) {
        aliases.set(displacedId, makeAlias(keeper, keeper));
        ignored.add(displacedId);
      } else if (!reassign) {
        aliases.set(spotifyId, makeAlias(keeper, source));
      }
    }
    if (wasAliased || displacedId || (promotion && !reassign)) await writeMergedSpotifyAlbumAliases(tx, aliases);
    if (wasIgnored || displacedId) {
      const value = [...ignored];
      await tx.insert(appSettings).values({ key: ignoredLibrarySpotifyIdsKey, value }).onConflictDoUpdate({
        target: appSettings.key, set: { value, updatedAt: new Date() },
      });
    }
  }
  return { preferLikedEdition, apply };
}
