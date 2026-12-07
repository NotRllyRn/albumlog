import { asc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import { albumArtists, albums, appSettings, artists, listenEvents, tracks } from "@/db/schema";
import { saveAlbumTracks } from "@/lib/admin-cms";
import { CmsError } from "@/lib/cms-api";
import { type Database, spotifyTrackFields, type Transaction } from "@/lib/enrichment/catalog";
import { isProviderFieldLocked } from "@/lib/field-locks";
import { likedAlbumsCacheKey, likedTracksSyncKey, type LikedAlbum, type LikedAlbumsCache } from "@/lib/liked-tracks";
import { isSpotifyAlbumId, SpotifyError, type SpotifyClient } from "@/lib/spotify";
import { importSpotifyAlbum, queueListeningJobs } from "@/lib/tracker";

const dismissedKey = "ignored_liked_unlogged_ids";
const editionLabel = /^(?:(?:super |ultra )?deluxe(?: edition| version)?|expanded(?: edition| version)?|(?:\d{4} )?remaster(?:ed)?(?: (?:edition|version|\d{4}))?|(?:\d+(?:st|nd|rd|th) )?anniversary(?: edition| version| remaster)?|(?:with )?bonus tracks?(?: edition| version)?|explicit(?: edition| version)?|(?:the )?complete(?: edition| version)?|special edition|standard edition)$/;
const wrappedSuffix = /\s*(?:\(([^()]*)\)|\[([^\[\]]*)\])$/u;
const normalize = (value: string) => value.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();

export function normalizeBaseAlbumTitle(title: string): string {
  let base = normalize(title);
  for (;;) {
    const wrapped = wrappedSuffix.exec(base);
    const separator = [...base.matchAll(/\s+-\s+|\s*[–—]\s*|:\s+/g)].at(-1);
    const label = wrapped?.[1] ?? wrapped?.[2] ?? (separator && base.slice(separator.index + separator[0].length));
    const trailingPlus = /(?<!\+)\+$/.test(base);
    if (!trailingPlus && (!label || !editionLabel.test(label.trim()))) return base;
    const next = base.slice(0, trailingPlus ? -1 : wrapped?.index ?? separator?.index).trim();
    if (!next || next === base) return base;
    base = next;
  }
}

function getDateSuggestions(likedTracks: LikedAlbum["likedTracks"]) {
  const days = new Map<string, { date: string; isoTimestamp: string; trackTitles: string[] }>();
  for (const { addedAt, title } of likedTracks) {
    const isoTimestamp = new Date(addedAt).toISOString();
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
  releaseYear: albums.releaseYear, coverPath: albums.coverPath, coverUrl: albums.coverUrl,
};

function readReportCatalog(db: Database | Transaction) {
  return db.select({
    album: albumFields, spotifyId: albums.spotifyId, mbid: albums.mbid,
    artistName: artists.name, artistSpotifyId: artists.spotifyId,
  }).from(albums)
    .leftJoin(albumArtists, eq(albums.id, albumArtists.albumId))
    .leftJoin(artists, eq(albumArtists.artistId, artists.id))
    .orderBy(asc(albums.title), asc(albums.id));
}

type CatalogRow = Awaited<ReturnType<typeof readReportCatalog>>[number];
export type LikedUnloggedItem = LikedAlbum & {
  inCatalogAlbum: Pick<CatalogRow["album"], "id" | "slug" | "status" | "coverPath" | "coverUrl"> | null;
  artistListenedAlbums: (CatalogRow["album"] & { isPotentialDuplicate: boolean })[];
  potentialDuplicates: LikedUnloggedItem["artistListenedAlbums"];
  dateSuggestions: ReturnType<typeof getDateSuggestions>;
};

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
    const bySpotifyId = new Map(catalog.flatMap((row) => row.spotifyId ? [[row.spotifyId, row] as const] : []));
    const listened = catalog.filter(({ album }) => album.status !== "listen_to");
    const byArtistId = Map.groupBy(listened, ({ artistSpotifyId }) => artistSpotifyId);
    const byArtistName = Map.groupBy(listened, ({ artistName }) => artistName ? normalize(artistName) : null);
    const byMbid = Map.groupBy(listened, ({ mbid }) => mbid ? normalize(mbid) : null);

    for (const liked of likedAlbums) {
      const catalogRow = bySpotifyId.get(liked.spotifyId);
      if (catalogRow && catalogRow.album.status !== "listen_to") continue;
      const queued = catalogRow?.album;
      const inCatalogAlbum = queued ? {
        id: queued.id, slug: queued.slug, status: queued.status, coverPath: queued.coverPath, coverUrl: queued.coverUrl,
      } : null;
      const sameArtist = [
        ...liked.artistSpotifyIds.flatMap((id) => byArtistId.get(id) ?? []),
        ...liked.artistNames.map(normalize).filter(Boolean).flatMap((name) => byArtistName.get(name) ?? []),
      ];
      const byArtist = new Map(sameArtist.map((row) => [row.album.id, row]));
      const exactTitle = normalize(liked.title);
      if (exactTitle && [...byArtist.values()].some(({ album }) => normalize(album.title) === exactTitle)) continue;
      const mbid = catalogRow?.mbid ? normalize(catalogRow.mbid) : null;
      const title = normalizeBaseAlbumTitle(liked.title);
      const byDuplicate = new Map<string, LikedUnloggedItem["potentialDuplicates"][number]>();
      const artistListenedAlbums = [...byArtist.values()].map(({ album, mbid: listenedMbid }) => {
        const isPotentialDuplicate = (title !== "" && title === normalizeBaseAlbumTitle(album.title)) ||
          Boolean(mbid && listenedMbid && mbid === normalize(listenedMbid));
        const release = { ...album, isPotentialDuplicate };
        if (isPotentialDuplicate) byDuplicate.set(album.id, release);
        return release;
      }).sort((a, b) => a.title.localeCompare(b.title));
      if (mbid) {
        for (const { album } of byMbid.get(mbid) ?? []) {
          byDuplicate.set(album.id, { ...album, isPotentialDuplicate: true });
        }
      }
      const item = {
        ...liked,
        inCatalogAlbum,
        artistListenedAlbums,
        potentialDuplicates: [...byDuplicate.values()].sort((a, b) => a.title.localeCompare(b.title)),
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
      queued: items.filter(({ inCatalogAlbum }) => inCatalogAlbum).length,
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
  listenedAt,
  status: z.enum(["pending_review", "reviewed"]).default("pending_review"),
  rating: z.int().min(0).max(100).optional(),
});

export const likedUnloggedDismissInput = z.strictObject({ spotifyId: spotifyAlbumId, dismissed: z.boolean() });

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
  const { spotifyId, status, rating } = parsed.data;
  const date = new Date(parsed.data.listenedAt);

  return db.transaction(async (tx) => {
    async function findQueuedAlbum() {
      const [album] = await tx.select({
        ...albumFields, hidden: albums.hidden, lockedFields: albums.lockedFields, totalTracks: albums.totalTracks,
      }).from(albums).where(eq(albums.spotifyId, spotifyId)).for("update");
      if (album && album.status !== "listen_to") throw new CmsError("This album is already logged.", 409);
      if (album?.hidden) throw new CmsError("Unhide this album in the album editor before publishing.", 409);
      return album;
    }

    let album = await findQueuedAlbum();
    const hasTracks = album && await tx.$count(tracks, eq(tracks.albumId, album.id));
    const needsTracks = !hasTracks && !isProviderFieldLocked(album?.lockedFields ?? {}, "tracks");
    if (needsTracks) {
      const source = await spotify.getAlbum(spotifyId);
      if (source.id !== spotifyId) throw new SpotifyError("Spotify returned a different album.", 502);
      if (!album) {
        await importSpotifyAlbum(tx, source);
        album = (await findQueuedAlbum())!;
      }
      if (!isProviderFieldLocked(album.lockedFields, "tracks") &&
          !(await tx.$count(tracks, eq(tracks.albumId, album.id)))) {
        await saveAlbumTracks(tx, album.id, source.tracks.map(spotifyTrackFields));
      }
    }
    if (!album) throw new CmsError("Album not found.", 404);

    const [cached] = await tx.select({ value: appSettings.value }).from(appSettings)
      .where(eq(appSettings.key, likedAlbumsCacheKey));
    const liked = (cached?.value as LikedAlbumsCache | undefined)?.[spotifyId]?.likedTracks ?? [];
    if (liked.length) {
      const ids = new Set(liked.flatMap(({ spotifyId }) => spotifyId ? [spotifyId] : []));
      const titles = new Set(liked.map(({ title }) => normalize(title)));
      const titlesWithoutId = new Set(liked.filter(({ spotifyId }) => !spotifyId).map(({ title }) => normalize(title)));
      const catalogTracks = await tx.select({ id: tracks.id, title: tracks.title, spotifyId: tracks.spotifyId })
        .from(tracks).where(eq(tracks.albumId, album.id));
      const likedIds = catalogTracks.filter(({ spotifyId, title }) => spotifyId
        ? ids.has(spotifyId) || titlesWithoutId.has(normalize(title))
        : titles.has(normalize(title))).map(({ id }) => id);
      if (likedIds.length) await tx.update(tracks).set({ spotifyLiked: true }).where(inArray(tracks.id, likedIds));
    }

    const [published] = await tx.update(albums).set({
      status, rating,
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
