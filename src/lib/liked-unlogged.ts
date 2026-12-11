import { eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import { albums, appSettings, listenEvents, tracks } from "@/db/schema";
import { saveAlbumTracks } from "@/lib/admin-cms";
import { compatibleReleaseGroupCredits, conflictingArtistIds, conflictingEditionMetadata, normalizeArtistName, normalizeBaseAlbumTitle, normalizeExactTitle, sameAlbumCredits,
  spotifyAlbumCredits, spotifyReleaseYear, type ArtistIdentity, type EditionMetadata } from "@/lib/album-identity";
import { CmsError } from "@/lib/cms-api";
import { type Database, primaryCredits, readCatalogCredits, spotifyTrackFields, type Transaction } from "@/lib/enrichment/catalog";
import { isProviderFieldLocked } from "@/lib/field-locks";
import { likedAlbumCredits, likedAlbumsCacheKey, likedTracksSyncKey, type LikedAlbum, type LikedAlbumsCache } from "@/lib/liked-tracks";
import { isSpotifyAlbumId, isSpotifyError, SpotifyError, type SpotifyAlbum, type SpotifyClient } from "@/lib/spotify";
import { lockSpotifyCatalog, prepareSpotifyAlbumIdRestore } from "@/lib/spotify-catalog";
import { importSpotifyAlbum, queueListeningJobs } from "@/lib/tracker";

const dismissedKey = "ignored_liked_unlogged_ids";

function getDateSuggestions(likedTracks: LikedAlbum["likedTracks"]) {
  const days = new Map<string, { date: string; isoTimestamp: string; trackTitles: string[] }>();
  for (const { addedAt, title } of likedTracks) {
    const timestamp = new Date(addedAt);
    if (!Number.isFinite(timestamp.getTime())) continue;
    const isoTimestamp = timestamp.toISOString();
    const date = isoTimestamp.slice(0, 10);
    const day = days.get(date) ?? { date, isoTimestamp, trackTitles: [] };
    if (isoTimestamp < day.isoTimestamp) day.isoTimestamp = isoTimestamp;
    day.trackTitles.push(title);
    days.set(date, day);
  }
  return [...days.values()].sort((a, b) => b.date.localeCompare(a.date))
    .map((day) => ({ ...day, trackCount: day.trackTitles.length }));
}

const albumFields = {
  id: albums.id, slug: albums.slug, title: albums.title, status: albums.status, rating: albums.rating,
  releaseYear: albums.releaseYear, totalTracks: albums.totalTracks, coverPath: albums.coverPath, coverUrl: albums.coverUrl,
};

async function readReportCatalog(db: Database | Transaction) {
  const rows = await db.select({
    album: { ...albumFields, hidden: albums.hidden }, spotifyId: albums.spotifyId, mbid: albums.mbid,
  }).from(albums);
  const credits = await readCatalogCredits(db);
  return rows.map((row) => {
    const albumCredits = credits.get(row.album.id) ?? [];
    return { ...row, credits: albumCredits, primaryCredits: primaryCredits(albumCredits),
      exactTitle: normalizeExactTitle(row.album.title), baseTitle: normalizeBaseAlbumTitle(row.album.title),
      mbid: normalizeExactTitle(row.mbid ?? "") };
  });
}

type CatalogRow = Awaited<ReturnType<typeof readReportCatalog>>[number];
export type LikedUnloggedItem = LikedAlbum & {
  inCatalogAlbum: Pick<CatalogRow["album"], "id" | "slug" | "status" | "coverPath" | "coverUrl" | "hidden"> | null;
  catalogConflict: boolean;
  conflictingQueuedAlbums: Pick<CatalogRow["album"], "id" | "slug">[];
  artistListenedAlbums: (CatalogRow["album"] & { isPotentialDuplicate: boolean; editionConflict: boolean })[];
  potentialDuplicates: LikedUnloggedItem["artistListenedAlbums"];
  dateSuggestions: ReturnType<typeof getDateSuggestions>;
};

function indexCatalog(catalog: CatalogRow[]) {
  return {
    bySpotifyId: new Map(catalog.flatMap((row) => row.spotifyId ? [[row.spotifyId, row] as const] : [])),
    byTitle: Map.groupBy(catalog, ({ exactTitle }) => exactTitle),
  };
}

type SourceEdition = EditionMetadata & { title: string; credits: ArtistIdentity[] };

function fromLikedAlbum(liked: LikedAlbum): SourceEdition {
  return { title: liked.title, credits: likedAlbumCredits(liked), totalTracks: liked.totalTracks,
    releaseYear: spotifyReleaseYear(liked.releaseDate) };
}

function fromSpotifyAlbum(source: SpotifyAlbum): SourceEdition {
  return { title: source.name, credits: spotifyAlbumCredits(source.artists), totalTracks: source.total_tracks,
    releaseYear: spotifyReleaseYear(source.release_date) };
}

function exactEditionMatch(a: SourceEdition, b: SourceEdition) {
  const title = normalizeExactTitle(a.title);
  return Boolean(title && title === normalizeExactTitle(b.title) && sameAlbumCredits(a.credits, b.credits) &&
    !conflictingEditionMetadata(a, b));
}

function findCatalogMatch(
  { bySpotifyId, byTitle }: ReturnType<typeof indexCatalog>,
  spotifyId: string, source: SourceEdition,
) {
  const direct = bySpotifyId.get(spotifyId);
  const exactTitle = normalizeExactTitle(source.title);
  const matches = exactTitle ? byTitle.get(exactTitle) ?? [] : [];
  const sameArtist = matches.filter((row) => row !== direct && sameAlbumCredits(source.credits, row.primaryCredits));
  const compatible = sameArtist.filter(({ album }) => !conflictingEditionMetadata(source, album));
  const logged = Boolean((direct && direct.album.status !== "listen_to") || compatible.some(({ album }) => album.status !== "listen_to"));
  const queued = compatible.filter(({ album }) => album.status === "listen_to");
  const differentEditions = sameArtist.filter(({ album }) => conflictingEditionMetadata(source, album));
  const conflicts = !direct && queued.length > 1
    ? queued.map(({ album }) => ({ id: album.id, slug: album.slug })).sort((a, b) => a.slug.localeCompare(b.slug)) : [];
  return { logged, queued: direct ?? (queued.length === 1 ? queued[0] : undefined), conflicts, differentEditions };
}

export async function getLikedUnloggedReport(db: Database | Transaction) {
  const settings = await db.select().from(appSettings)
    .where(inArray(appSettings.key, [likedAlbumsCacheKey, dismissedKey, likedTracksSyncKey]));
  const cache = settings.find(({ key }) => key === likedAlbumsCacheKey)?.value as LikedAlbumsCache | undefined;
  const ignored = settings.find(({ key }) => key === dismissedKey)?.value;
  const ignoredIds = new Set(Array.isArray(ignored) ? ignored : []);
  const lastSyncAt = cache
    ? settings.find(({ key }) => key === likedTracksSyncKey)?.updatedAt.toISOString() ?? null
    : null;
  const items: LikedUnloggedItem[] = [];
  const dismissed: LikedUnloggedItem[] = [];
  const likedAlbums = Object.values(cache ?? {});

  if (likedAlbums.length) {
    const catalog = await readReportCatalog(db);
    const index = indexCatalog(catalog);
    const listened = catalog.filter(({ album }) => album.status !== "listen_to");
    const byBase = Map.groupBy(listened, ({ baseTitle }) => baseTitle);
    const byMbid = Map.groupBy(listened, ({ mbid }) => mbid);
    const byCredit = new Map<string, Set<CatalogRow>>();
    for (const row of listened) {
      for (const { artistSpotifyId, artistName } of row.credits) {
        const name = normalizeArtistName(artistName ?? "");
        const keys = [...(artistSpotifyId ? [`id:${artistSpotifyId}`] : []), ...(name ? [`name:${name}`] : [])];
        for (const key of keys) {
          const credited = byCredit.get(key) ?? new Set();
          credited.add(row);
          byCredit.set(key, credited);
        }
      }
    }
    const byTitle = (a: CatalogRow["album"], b: CatalogRow["album"]) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id);

    for (const liked of likedAlbums) {
      const source = fromLikedAlbum(liked);
      const match = findCatalogMatch(index, liked.spotifyId, source);
      if (match.logged) continue;
      const queued = match.queued?.album;
      const inCatalogAlbum = queued ? {
        id: queued.id, slug: queued.slug, status: queued.status, coverPath: queued.coverPath, coverUrl: queued.coverUrl,
        hidden: queued.hidden,
      } : null;
      const exactTitle = normalizeExactTitle(liked.title);
      const baseTitle = normalizeBaseAlbumTitle(liked.title);
      const artistRows = new Set([
        ...liked.artistSpotifyIds.flatMap((id) => [...(byCredit.get(`id:${id}`) ?? [])]),
        ...liked.artistNames.map(normalizeArtistName).flatMap((name) => [...(byCredit.get(`name:${name}`) ?? [])]),
      ].filter((row) => sameAlbumCredits(source.credits, row.credits) || !conflictingArtistIds(source.credits, row.credits)));
      const mbid = match.queued?.mbid;
      const differentEditions = new Set(match.differentEditions);
      const duplicates = new Set([
        ...(baseTitle ? (byBase.get(baseTitle) ?? []).filter((row) => sameAlbumCredits(source.credits, row.primaryCredits)) : []),
        ...(mbid ? (byMbid.get(mbid) ?? []).filter((row) => compatibleReleaseGroupCredits(source.credits, row.primaryCredits)) : []),
      ].filter((row) => row.exactTitle !== exactTitle));
      for (const row of differentEditions) duplicates.add(row);
      const reviewFields = (row: CatalogRow) => ({ ...row.album, isPotentialDuplicate: duplicates.has(row), editionConflict: differentEditions.has(row) });
      const item = {
        ...liked,
        inCatalogAlbum,
        catalogConflict: match.conflicts.length > 0,
        conflictingQueuedAlbums: match.conflicts,
        artistListenedAlbums: Array.from(artistRows, reviewFields).sort(byTitle),
        potentialDuplicates: Array.from(duplicates, reviewFields).sort(byTitle),
        dateSuggestions: getDateSuggestions(liked.likedTracks),
      };
      (ignoredIds.has(liked.spotifyId) ? dismissed : items).push(item);
    }
  }

  for (const list of [items, dismissed]) {
    list.sort((a, b) => (b.dateSuggestions[0]?.date ?? "").localeCompare(a.dateSuggestions[0]?.date ?? "") ||
      a.title.localeCompare(b.title) || a.spotifyId.localeCompare(b.spotifyId));
  }
  return {
    items, dismissed, lastSyncAt,
    summary: {
      total: items.length,
      queued: items.filter(({ inCatalogAlbum, catalogConflict }) => inCatalogAlbum || catalogConflict).length,
      potentialDuplicates: items.filter(({ potentialDuplicates }) => potentialDuplicates.length).length,
      dismissed: dismissed.length,
    },
  };
}

export type LikedUnloggedReport = Awaited<ReturnType<typeof getLikedUnloggedReport>>;

const spotifyAlbumId = z.string().refine(isSpotifyAlbumId, "Invalid Spotify album ID.");
const listenedAt = z.union([z.iso.date(), z.iso.datetime({ offset: true })])
  .refine((value) => !value.startsWith("0000") && Number.isFinite(Date.parse(value)), "Invalid listen date.");

export const likedUnloggedPublishInput = z.strictObject({
  spotifyId: spotifyAlbumId,
  expectedCatalogId: z.guid().toLowerCase().nullable(),
  listenedAt,
  status: z.enum(["pending_review", "reviewed"]).default("pending_review"),
  rating: z.int().min(0).max(100).optional(),
});

export const likedUnloggedDismissInput = z.strictObject({ spotifyId: spotifyAlbumId, dismissed: z.boolean() });
export const likedUnloggedUnlikeInput = z.strictObject({ spotifyId: spotifyAlbumId });

export async function removeLikedSongsForUnloggedAlbum(
  db: Database,
  spotify: Pick<SpotifyClient, "removeSavedTracks">,
  spotifyId: string,
): Promise<{ removedTracks: number }> {
  if (!isSpotifyAlbumId(spotifyId)) throw new CmsError("Invalid Spotify album ID.");
  const [cached] = await db.select({ value: appSettings.value }).from(appSettings)
    .where(eq(appSettings.key, likedAlbumsCacheKey));
  const cache = (cached?.value as LikedAlbumsCache | undefined) ?? {};
  const entry = cache[spotifyId];
  if (!entry) throw new CmsError("Release not found in Liked Songs cache.", 404);

  const trackIds = [...new Set(
    entry.likedTracks.map((track) => track.spotifyId).filter((id): id is string => isSpotifyAlbumId(id)),
  )];
  if (!trackIds.length) {
    throw new CmsError("No Spotify track IDs available to remove for this release.", 409);
  }

  await spotify.removeSavedTracks(trackIds);

  const updatedAt = new Date();
  await db.transaction(async (tx) => {
    await tx.update(appSettings).set({
      value: sql`${appSettings.value} - ${spotifyId}::text`,
      updatedAt,
    }).where(eq(appSettings.key, likedAlbumsCacheKey));
    await tx.update(appSettings).set({
      value: sql`${appSettings.value} - ${spotifyId}::text`,
      updatedAt,
    }).where(eq(appSettings.key, dismissedKey));
    await tx.update(tracks).set({ spotifyLiked: false }).where(inArray(tracks.spotifyId, trackIds));
  });

  return { removedTracks: trackIds.length };
}

export async function saveLikedUnloggedToSpotify(
  db: Database,
  spotify: Pick<SpotifyClient, "saveAlbumsToLibrary" | "getAlbum">,
  spotifyId: string,
): Promise<{ album: { id: string; title: string } }> {
  if (!isSpotifyAlbumId(spotifyId)) throw new CmsError("Invalid Spotify album ID.");
  await spotify.saveAlbumsToLibrary([spotifyId]);
  const source = await spotify.getAlbum(spotifyId);
  if (source.id !== spotifyId) throw new SpotifyError("Spotify returned a different album.", 502);

  const album = await db.transaction(async (tx) => {
    await lockSpotifyCatalog(tx);
    const index = indexCatalog(await readReportCatalog(tx));
    const match = findCatalogMatch(index, spotifyId, fromSpotifyAlbum(source));
    if (match.queued) {
      return { id: match.queued.album.id, title: match.queued.album.title };
    }
    const { album: imported } = await importSpotifyAlbum(tx, source);
    await queueListeningJobs(tx, imported.id, true);
    return { id: imported.id, title: imported.title };
  });

  return { album };
}

export async function setLikedUnloggedDismissed(db: Database | Transaction, spotifyId: string, dismissed: boolean) {
  if (!isSpotifyAlbumId(spotifyId)) throw new CmsError("Invalid Spotify album ID.");
  const updatedAt = new Date();
  await db.insert(appSettings).values({ key: dismissedKey, value: dismissed ? [spotifyId] : [], updatedAt })
    .onConflictDoUpdate({
      target: appSettings.key,
      set: {
        updatedAt,
        value: dismissed
          ? sql`(${appSettings.value} - ${spotifyId}::text) || excluded.value`
          : sql`${appSettings.value} - ${spotifyId}::text`,
      },
    });
}

export async function publishLikedUnloggedAlbum(
  db: Database,
  spotify: Pick<SpotifyClient, "getAlbum">,
  input: z.input<typeof likedUnloggedPublishInput>,
) {
  const parsed = likedUnloggedPublishInput.safeParse(input);
  if (!parsed.success) throw new CmsError(parsed.error.issues[0].message);
  const { spotifyId, expectedCatalogId, status, rating } = parsed.data;
  const date = new Date(parsed.data.listenedAt);

  return db.transaction(async (tx) => {
    await lockSpotifyCatalog(tx);
    const [cached] = await tx.select({ value: appSettings.value }).from(appSettings)
      .where(eq(appSettings.key, likedAlbumsCacheKey));
    const liked = (cached?.value as LikedAlbumsCache | undefined)?.[spotifyId];
    const index = indexCatalog(await readReportCatalog(tx));

    async function fetchAlbum(id: string) {
      const source = await spotify.getAlbum(id);
      if (source.id !== id) throw new SpotifyError("Spotify returned a different album.", 502);
      return source;
    }

    async function lockQueuedAlbum(id: string, expectedId?: string | null) {
      const [album] = await tx.select({
        ...albumFields, hidden: albums.hidden, lockedFields: albums.lockedFields,
        spotifyId: albums.spotifyId, mbid: albums.mbid,
      }).from(albums).where(eq(albums.id, id)).for("update");
      if (!album || (expectedId !== undefined && album.id !== expectedId)) throw catalogChanged();
      if (album.status !== "listen_to") throw new CmsError("This album is already logged.", 409);
      if (album.hidden) throw new CmsError("Unhide this album in the album editor before publishing.", 409);
      return album;
    }

    function catalogChanged() {
      return new CmsError("The catalog entry changed. Refresh Liked unlogged and reopen Publish.", 409);
    }

    let source: SpotifyAlbum | undefined;
    const direct = index.bySpotifyId.get(spotifyId);
    let identity = liked ? fromLikedAlbum(liked) : direct
      ? { ...direct.album, credits: direct.primaryCredits } : { title: "", credits: [] };
    let match = findCatalogMatch(index, spotifyId, identity);
    if (!match.logged && !match.queued && !match.conflicts.length) {
      if (expectedCatalogId) throw catalogChanged();
      source = await fetchAlbum(spotifyId);
      identity = fromSpotifyAlbum(source);
      // The album editor can add or change a catalog row while Spotify is being queried.
      match = findCatalogMatch(indexCatalog(await readReportCatalog(tx)), spotifyId, identity);
    }
    if (match.logged) throw new CmsError("This album is already logged.", 409);
    if (match.conflicts.length) throw new CmsError("Several queued entries match this album. Review the linked catalog entries before publishing.", 409);

    let album;
    let lockedIdentity: SourceEdition | undefined;
    if (match.queued) {
      album = await lockQueuedAlbum(match.queued.album.id, expectedCatalogId);
      if (album.spotifyId !== spotifyId) {
        const credits = await readCatalogCredits(tx, album.id);
        lockedIdentity = { ...album, credits: primaryCredits(credits.get(album.id) ?? []) };
        if (!exactEditionMatch(identity, lockedIdentity)) throw catalogChanged();
      }
    } else {
      const imported = await importSpotifyAlbum(tx, source ?? await fetchAlbum(spotifyId));
      if (!imported.inserted) throw catalogChanged();
      album = await lockQueuedAlbum(imported.album.id);
    }
    const tracksLocked = isProviderFieldLocked(album.lockedFields, "tracks");
    const hasTracks = !tracksLocked && Boolean(await tx.$count(tracks, eq(tracks.albumId, album.id)));
    const restore = await prepareSpotifyAlbumIdRestore(tx, spotifyId, lockedIdentity ? {
      keeper: { ...album, artistName: lockedIdentity.credits[0]?.artistName ?? null, primaryCredits: lockedIdentity.credits },
      source: { ...identity, artistName: identity.credits[0]?.artistName ?? null, primaryCredits: identity.credits, mbid: null },
      preserveTracklist: tracksLocked || hasTracks,
    } : undefined);
    let reassign = false;
    if (!tracksLocked && !hasTracks) {
      const tracklistId = restore.preferLikedEdition ? spotifyId : album.spotifyId ?? spotifyId;
      let trackSource;
      try {
        trackSource = source?.id === tracklistId ? source : await fetchAlbum(tracklistId);
      } catch (error) {
        if (tracklistId === spotifyId || !lockedIdentity || !isSpotifyError(error) || error.status !== 404) throw error;
        trackSource = source ?? await fetchAlbum(spotifyId);
      }
      if (lockedIdentity) {
        const trackEdition = fromSpotifyAlbum(trackSource);
        if (!exactEditionMatch(trackEdition, lockedIdentity) || !exactEditionMatch(trackEdition, identity)) {
          throw new CmsError("Spotify returned a different edition. Refresh Liked unlogged and check the catalog entry.", 409);
        }
      }
      reassign = Boolean(lockedIdentity && trackSource.id === spotifyId);
      await saveAlbumTracks(tx, album.id, trackSource.tracks.map(spotifyTrackFields));
    }

    if (liked?.likedTracks.length) {
      const ids = new Set(liked.likedTracks.flatMap(({ spotifyId }) => spotifyId ? [spotifyId] : []));
      const titles = new Set(liked.likedTracks.map(({ title }) => normalizeExactTitle(title)));
      const titlesWithoutId = new Set(liked.likedTracks.filter(({ spotifyId }) => !spotifyId).map(({ title }) => normalizeExactTitle(title)));
      const catalogTracks = await tx.select({ id: tracks.id, title: tracks.title, spotifyId: tracks.spotifyId })
        .from(tracks).where(eq(tracks.albumId, album.id));
      const alternateSpotifyId = !reassign && album.spotifyId !== spotifyId;
      const likedIds = catalogTracks.filter((track) => {
        if (track.spotifyId && ids.has(track.spotifyId)) return true;
        const title = normalizeExactTitle(track.title);
        return alternateSpotifyId || !track.spotifyId ? titles.has(title) : titlesWithoutId.has(title);
      }).map(({ id }) => id);
      if (likedIds.length) {
        await tx.update(tracks).set({ spotifyLiked: true }).where(inArray(tracks.id, likedIds));
      }
    }

    await restore.apply(reassign);
    const [published] = await tx.update(albums).set({
      status, rating,
      spotifyId: reassign ? spotifyId : undefined,
      spotifyUrl: reassign && !isProviderFieldLocked(album.lockedFields, "spotifyUrl") ? `https://open.spotify.com/album/${spotifyId}` : undefined,
      firstListenedAt: sql`least(${albums.firstListenedAt}, ${date.toISOString()}::timestamptz)`,
      lastListenedAt: sql`greatest(${albums.lastListenedAt}, ${date.toISOString()}::timestamptz)`,
      listenCount: sql`greatest(${albums.listenCount}, 1)`,
      updatedAt: new Date(),
    }).where(eq(albums.id, album.id)).returning({
      ...albumFields, firstListenedAt: albums.firstListenedAt, lastListenedAt: albums.lastListenedAt,
      listenCount: albums.listenCount, spotifyId: albums.spotifyId,
    });
    await tx.insert(listenEvents).values({
      albumId: album.id, source: "manual", listenedAt: date, totalTracks: album.totalTracks,
    });
    await queueListeningJobs(tx, album.id, true);
    await setLikedUnloggedDismissed(tx, spotifyId, false);
    return published;
  });
}
