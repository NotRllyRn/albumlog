import { and, asc, avg, count, countDistinct, desc, eq, gt, inArray, isNotNull, lte, sql, sum } from "drizzle-orm";
import { z } from "zod";

import { getDatabase } from "@/db";
import { albumArtists, albumGenres, albums, appSettings, artists, genres, inProgressTracks, listenEvents, playbackState, tracks } from "@/db/schema";
import type { Transaction } from "@/lib/enrichment/catalog";
import { mediaUrl } from "@/lib/media-path";
import { playablePreviewUrl } from "@/lib/preview-url";
import {
  albumSummaryFields, publicArtistFields, publicGenreFields, publicListenedAlbum, withAlbumTaxonomy,
} from "@/lib/public-albums";

const readOnly = { isolationLevel: "repeatable read", accessMode: "read only" } as const;
const topLimit = 10;
const recentLimit = 20;
const dayMs = 86_400_000;
const playbackTtlMs = 90_000;

export const statsYearInput = z.union([z.literal("all"), z.string().regex(/^\d{4}$/).refine((year) => year !== "0000")])
  .default("all");

export function getStats(year: z.infer<typeof statsYearInput>) {
  const { db } = getDatabase();
  const eventPeriod = year === "all" ? undefined : sql`${listenEvents.listenedAt}
    >= (${year + "-01-01"}::date::timestamp at time zone 'UTC') and ${listenEvents.listenedAt}
    < ((${year + "-01-01"}::date + interval '1 year') at time zone 'UTC')`;

  return db.transaction(async (tx) => {
    const eventYear = sql<number>`extract(year from ${listenEvents.listenedAt} at time zone 'UTC')`.mapWith(Number);
    const yearRows = await tx.selectDistinct({ year: eventYear }).from(listenEvents)
      .innerJoin(albums, eq(listenEvents.albumId, albums.id)).where(publicListenedAlbum).orderBy(desc(eventYear));

    const scoped = tx.$with("stats_albums").as(tx.select({
      id: albums.id, rating: albums.rating, favorite: albums.favorite, status: albums.status,
      lengthMs: albums.lengthMs, releaseYear: albums.releaseYear, listens: count(listenEvents.id).as("listen_count"),
    }).from(albums).leftJoin(listenEvents, and(eq(listenEvents.albumId, albums.id), eventPeriod))
      .where(publicListenedAlbum).groupBy(albums.id).having(year === "all" ? undefined : gt(count(listenEvents.id), 0)));

    const albumListens = sum(scoped.listens).mapWith(Number);
    const [summary] = await tx.with(scoped).select({
      totalAlbums: count(),
      totalListens: sql<number>`coalesce(${albumListens}, 0)`.mapWith(Number),
      totalHours: sql<number>`coalesce(sum(${scoped.lengthMs} * ${scoped.listens}), 0) / 3600000.0`.mapWith(Number),
      avgRating: avg(scoped.rating).mapWith(Number),
      favoritesCount: sql<number>`count(*) filter (where ${scoped.favorite})`.mapWith(Number),
      pendingReviewCount: sql<number>`count(*) filter (where ${scoped.status} = 'pending_review')`.mapWith(Number),
    }).from(scoped);

    const eventMonth = sql<string>`to_char(${listenEvents.listenedAt} at time zone 'UTC', 'YYYY-MM')`;
    const monthlyRows = await tx.select({
      month: eventMonth, albums: countDistinct(albums.id), listens: count(),
    }).from(listenEvents).innerJoin(albums, eq(listenEvents.albumId, albums.id))
      .where(and(publicListenedAlbum, eventPeriod)).groupBy(eventMonth).orderBy(eventMonth);
    const byMonth = new Map(monthlyRows.map((row) => [row.month, row]));
    const monthlyCadence = year === "all" ? monthlyRows : Array.from({ length: 12 }, (_, index) => {
      const month = `${year}-${String(index + 1).padStart(2, "0")}`;
      return byMonth.get(month) ?? { month, albums: 0, listens: 0 };
    });

    const ratingDistribution = await tx.with(scoped).select({ rating: scoped.rating, albumCount: count() })
      .from(scoped).where(isNotNull(scoped.rating)).groupBy(scoped.rating).orderBy(asc(scoped.rating));
    const topArtists = await tx.with(scoped).select({
      ...publicArtistFields, albumCount: count(), listenCount: albumListens,
    }).from(scoped).innerJoin(albumArtists, eq(albumArtists.albumId, scoped.id))
      .innerJoin(artists, eq(albumArtists.artistId, artists.id)).groupBy(artists.id)
      .orderBy(desc(albumListens), desc(count()), asc(artists.name), asc(artists.id)).limit(topLimit);
    const topGenres = await tx.with(scoped).select({
      ...publicGenreFields, albumCount: count(), listenCount: albumListens,
    }).from(scoped).innerJoin(albumGenres, eq(albumGenres.albumId, scoped.id))
      .innerJoin(genres, eq(albumGenres.genreId, genres.id)).groupBy(genres.id)
      .orderBy(desc(albumListens), desc(count()), asc(genres.name), asc(genres.id)).limit(topLimit);

    const decade = sql<number>`(${scoped.releaseYear} / 10) * 10`;
    const releaseDecades = await tx.with(scoped).select({ decade, albumCount: count() }).from(scoped)
      .where(isNotNull(scoped.releaseYear)).groupBy(decade).orderBy(decade);

    const rows = await tx.select({ event: listenEvents, album: albumSummaryFields })
      .from(listenEvents).innerJoin(albums, eq(listenEvents.albumId, albums.id))
      .where(and(publicListenedAlbum, eventPeriod)).orderBy(desc(listenEvents.listenedAt), asc(listenEvents.id)).limit(recentLimit);
    const recentAlbums = await withAlbumTaxonomy(tx, rows.map(({ album }) => album));
    const recentEvents = rows.map(({ event }, index) => ({ ...event, album: recentAlbums[index] }));

    const lastTrackAt = sql<Date>`max(${inProgressTracks.updatedAt})`.mapWith(inProgressTracks.updatedAt);
    const [latestInProgress] = year === "all"
      ? await tx.select({ album: albumSummaryFields, listenedAt: lastTrackAt })
        .from(inProgressTracks).innerJoin(albums, eq(inProgressTracks.albumId, albums.id))
        .where(and(eq(albums.hidden, false), eq(albums.status, "in_progress")))
        .groupBy(albums.id).orderBy(desc(lastTrackAt)).limit(1)
      : [];
    const latestCompleted = recentEvents[0];
    let lastSpun: { album: typeof recentAlbums[number]; listenedAt: Date; inProgress: boolean } | null =
      latestCompleted?.album ? { album: latestCompleted.album, listenedAt: latestCompleted.listenedAt, inProgress: false } : null;
    if (latestInProgress && (!lastSpun || latestInProgress.listenedAt > lastSpun.listenedAt)) {
      const [enriched] = await withAlbumTaxonomy(tx, [latestInProgress.album]);
      if (enriched) lastSpun = { album: enriched, listenedAt: latestInProgress.listenedAt, inProgress: true };
    }

    return {
      availableYears: yearRows.map((row) => row.year), summary, monthlyCadence,
      ratingDistribution, topArtists, topGenres, releaseDecades, recentEvents, lastSpun,
    };
  }, readOnly);
}

async function withRecapPreviews<T extends { id: string }>(tx: Transaction, items: T[]) {
  const previews = new Map<string, { previewUrl: string; previewTrackTitle: string }>();
  if (items.length) {
    const rows = await tx.select({ albumId: tracks.albumId, title: tracks.title, url: tracks.previewUrl }).from(tracks)
      .where(and(inArray(tracks.albumId, items.map(({ id }) => id)), isNotNull(tracks.previewUrl)))
      .orderBy(desc(tracks.highlight), asc(tracks.discNumber), asc(tracks.trackNumber), asc(tracks.id));
    for (const row of rows) {
      const previewUrl = playablePreviewUrl(row.url);
      if (previewUrl && !previews.has(row.albumId)) previews.set(row.albumId, { previewUrl, previewTrackTitle: row.title });
    }
  }
  return items.map((item) => ({ ...item, ...(previews.get(item.id) ?? { previewUrl: null, previewTrackTitle: null }) }));
}

async function getArchiveSummary(tx: Transaction) {
  const totalAlbums = await tx.$count(albums, publicListenedAlbum);
  const [{ totalArtists }] = await tx.select({ totalArtists: countDistinct(albumArtists.artistId) })
    .from(albumArtists).innerJoin(albums, eq(albumArtists.albumId, albums.id)).where(publicListenedAlbum);
  const topGenres = await tx.select({ ...publicGenreFields, albumCount: count() }).from(genres)
    .innerJoin(albumGenres, eq(albumGenres.genreId, genres.id))
    .innerJoin(albums, eq(albumGenres.albumId, albums.id)).where(publicListenedAlbum).groupBy(genres.id)
    .orderBy(desc(count()), asc(genres.name), asc(genres.id)).limit(topLimit);
  const favorites = await tx.select(albumSummaryFields).from(albums).where(and(publicListenedAlbum, eq(albums.favorite, true)))
    .orderBy(sql`${albums.rating} desc nulls last`, sql`${albums.lastListenedAt} desc nulls last`, asc(albums.id));
  const favoriteAlbums = await withRecapPreviews(tx, await withAlbumTaxonomy(tx, favorites));

  return { totalAlbums, totalArtists, topGenres, favoriteAlbums };
}

export function getRecap(since: Date | null, now = new Date()) {
  const { db } = getDatabase();
  return db.transaction(async (tx) => {
    const archiveSummary = await getArchiveSummary(tx);
    const daysSince = since ? Math.max(0, Math.floor((now.getTime() - since.getTime()) / dayMs)) : 0;
    if (!since || since >= now) {
      return { since, daysSince, hasNewActivity: false, newAlbums: [], newListenCount: 0, topGenre: null, archiveSummary };
    }

    const newListens = and(
      publicListenedAlbum, gt(listenEvents.listenedAt, since), lte(listenEvents.listenedAt, now),
    );
    const [{ newListenCount }] = await tx.select({ newListenCount: count() }).from(listenEvents)
      .innerJoin(albums, eq(listenEvents.albumId, albums.id)).where(newListens);
    const [topGenre] = await tx.select({ ...publicGenreFields, listenCount: count() }).from(listenEvents)
      .innerJoin(albums, eq(listenEvents.albumId, albums.id))
      .innerJoin(albumGenres, eq(albumGenres.albumId, albums.id))
      .innerJoin(genres, eq(albumGenres.genreId, genres.id)).where(newListens).groupBy(genres.id)
      .orderBy(desc(count()), asc(genres.name), asc(genres.id)).limit(1);

    const firstListen = sql`least(${albums.firstListenedAt}, min(${listenEvents.listenedAt}))`;
    const rows = await tx.select(albumSummaryFields).from(albums)
      .leftJoin(listenEvents, eq(listenEvents.albumId, albums.id)).where(publicListenedAlbum)
      .groupBy(albums.id).having(and(gt(firstListen, since), lte(firstListen, now)))
      .orderBy(desc(firstListen), asc(albums.id));
    const newAlbums = await withRecapPreviews(tx, await withAlbumTaxonomy(tx, rows));
    return {
      since, daysSince, hasNewActivity: newListenCount > 0 || newAlbums.length > 0,
      newAlbums, newListenCount, topGenre: topGenre ?? null, archiveSummary,
    };
  }, readOnly);
}

const playbackDetails = z.object({
  itemType: z.enum(["track", "episode"]).default("track"),
  trackTitle: z.string().min(1),
  trackSpotifyId: z.string().nullable(),
  linkedTrackSpotifyId: z.string().nullish(),
  artistName: z.string().nullish(),
  albumTitle: z.string().nullish(),
  coverUrl: z.string().nullish(),
  spotifyUrl: z.string().nullish(),
  previewUrl: z.string().nullish(),
  isAlbumListening: z.boolean().default(false),
  contextType: z.string().nullish(),
  shuffleState: z.boolean().default(false),
});

export async function getNowPlaying(now = Date.now()) {
  const { db } = getDatabase();
  const [row] = await db.select({
    state: playbackState,
    album: {
      slug: albums.slug, title: albums.title, status: albums.status, hidden: albums.hidden,
      coverUrl: albums.coverUrl, coverPath: albums.coverPath,
    },
    snapshot: appSettings.value,
  }).from(playbackState).leftJoin(albums, eq(playbackState.albumId, albums.id))
    .leftJoin(appSettings, eq(appSettings.key, "live_playback")).where(eq(playbackState.singleton, true));

  const updatedAt = row?.state.updatedAt ?? null;
  const idle = { isPlaying: false, isAlbumListening: false, contextType: null, shuffleState: false, updatedAt, track: null };
  if (!row?.state.isPlaying || row.album?.hidden || now - row.state.updatedAt.getTime() >= playbackTtlMs) return idle;

  const live = playbackDetails.safeParse(row.snapshot);
  const { trackSpotifyId, positionMs, durationMs } = row.state;
  if (!live.success || live.data.trackSpotifyId !== trackSpotifyId) return idle;

  const { itemType, trackTitle, artistName, albumTitle, coverUrl, spotifyUrl, isAlbumListening, contextType, shuffleState } = live.data;
  let previewUrl = playablePreviewUrl(live.data.previewUrl);
  const catalogTrackId = live.data.linkedTrackSpotifyId ?? trackSpotifyId;
  if (!previewUrl && itemType === "track" && row.state.albumId && catalogTrackId) {
    const candidates = await db.select({ url: tracks.previewUrl }).from(tracks)
      .where(and(eq(tracks.albumId, row.state.albumId), eq(tracks.spotifyId, catalogTrackId), isNotNull(tracks.previewUrl)))
      .orderBy(asc(tracks.discNumber), asc(tracks.trackNumber), asc(tracks.id));
    previewUrl = candidates.map(({ url }) => playablePreviewUrl(url)).find(Boolean) ?? null;
  }
  return {
    isPlaying: true, isAlbumListening, contextType: contextType ?? null, shuffleState, updatedAt,
    track: {
      type: itemType, title: trackTitle, artistName: artistName ?? null, albumTitle: row.album?.title ?? albumTitle ?? null,
      // Live playback shows titles and artwork while unpublished albums have no review link.
      albumSlug: row.album?.status === "in_progress" || row.album?.status === "listen_to" ? null : row.album?.slug ?? null,
      coverUrl: mediaUrl(row.album?.coverPath) ?? row.album?.coverUrl ?? coverUrl ?? null,
      spotifyTrackId: trackSpotifyId,
      spotifyUrl: spotifyUrl ?? (trackSpotifyId ? `https://open.spotify.com/${itemType}/${encodeURIComponent(trackSpotifyId)}` : null),
      positionMs, durationMs, previewUrl,
    },
  };
}
