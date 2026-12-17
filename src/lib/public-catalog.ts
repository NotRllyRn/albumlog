import { and, asc, desc, eq, exists, gte, inArray, lte, max, min, or, sql, type SQLWrapper } from "drizzle-orm";
import { z } from "zod";

import { getDatabase } from "@/db";
import { albumArtists, albumGenres, albums, artists, genres, listenEvents, releaseType, tracks } from "@/db/schema";
import { getLinkedEditions } from "@/lib/duplicate-editions";
import { isoTimestamp } from "@/lib/iso-timestamp";
import { readLikeState } from "@/lib/likes";
import {
  albumSummaryFields, listenedAlbum, publicAlbum, publicArtistFields, publicGenreFields,
  publicListenedAlbum, queuedAlbum, withAlbumTaxonomy,
} from "@/lib/public-albums";

const searchText = z.string().trim().max(200).refine((value) => !value.includes("\0"));
const slugs = z.array(z.string().max(255).regex(/^[\p{Letter}\p{Number}]+(?:-[\p{Letter}\p{Number}]+)*$/u)).max(100);
const bool = z.enum(["true", "false"]).transform((value) => value === "true");
const integer = z.string().regex(/^\d+$/).transform(Number);
const rating = integer.pipe(z.number().int().min(0).max(100));
const releaseYear = integer.pipe(z.number().int().min(0).max(9999));

const calendarDate = z.iso.date().refine((value) => !value.startsWith("0000"));
const releaseBound = z.union([z.string().regex(/^\d{4}$/).refine((value) => value !== "0000"), calendarDate]);
const dateOnly = calendarDate.transform((value) => new Date(value + "T00:00:00Z"));
const listenedFromInput = z.union([isoTimestamp, dateOnly]);
const listenedToInput = z.union([
  isoTimestamp.transform((date) => ({ date, wholeDay: false })),
  dateOnly.transform((date) => ({ date, wholeDay: true })),
]);

const catalogQuery = z.object({
  q: searchText.default("").transform((value) => [...value].length >= 2 ? value : ""),
  artist: slugs,
  genre: slugs,
  releaseType: z.enum(releaseType.enumValues).optional(),
  ratingMin: rating.optional(),
  ratingMax: rating.optional(),
  favorite: bool.optional(),
  explicit: bool.optional(),
  unreleased: bool.optional(),
  releaseYearMin: releaseYear.optional(),
  releaseYearMax: releaseYear.optional(),
  releaseYearFrom: releaseYear.optional(),
  releaseYearTo: releaseYear.optional(),
  releaseFrom: releaseBound.optional(),
  releaseTo: releaseBound.optional(),
  listenedFrom: listenedFromInput.optional(),
  listenedTo: listenedToInput.optional(),
  sort: z.enum(["recent", "rating", "title", "release_date", "oldest"]).default("recent"),
  page: integer.pipe(z.number().int().min(1).max(10_000)).optional().transform((value) => value ?? 1),
  limit: integer.pipe(z.number().int().min(1).max(100)).optional().transform((value) => value ?? 25),
  includeListenTo: bool.optional(),
}).refine(({ ratingMin, ratingMax }) => (ratingMin ?? 0) <= (ratingMax ?? 100))
  .transform(({ releaseYearFrom, releaseYearTo, releaseYearMin, releaseYearMax, ...query }) => ({
    ...query,
    releaseYearMin: releaseYearFrom ?? releaseYearMin,
    releaseYearMax: releaseYearTo ?? releaseYearMax,
  }))
  .refine(({ releaseYearMin, releaseYearMax }) => (releaseYearMin ?? 0) <= (releaseYearMax ?? 9999))
  .refine(({ releaseFrom, releaseTo }) => !releaseFrom || !releaseTo || releaseFrom <= releaseTo.padEnd(10, "9"))
  .refine(({ listenedFrom, listenedTo }) => !listenedFrom || !listenedTo ||
    (listenedTo.wholeDay ? listenedFrom.getTime() < listenedTo.date.getTime() + 86_400_000 : listenedFrom <= listenedTo.date));

export function parseCatalogQuery(params: URLSearchParams) {
  const multi = (name: string) => [...new Set(params.getAll(name).flatMap((value) =>
    value.split(",").map((slug) => slug.trim()).filter(Boolean),
  ))];
  return catalogQuery.safeParse({ ...Object.fromEntries(params), artist: multi("artist"), genre: multi("genre") });
}

function textMatch(column: SQLWrapper, query: string) {
  const term = "%" + query.replace(/[\\%_]/g, "\\$&") + "%";
  return sql`(${column} ilike ${term} or similarity(${column}, ${query}) >= 0.25
    or word_similarity(${query}, ${column}) >= 0.45)`;
}

const releaseDate = sql`coalesce(nullif(${albums.releaseDate}, ''), lpad(${albums.releaseYear}::text, 4, '0'))`;
const titleOrder = sql`lower(coalesce(${albums.sortTitle}, ${albums.title})) asc`;
const recentOrder = sql`${albums.lastListenedAt} desc nulls last`;
const sortOrders = {
  recent: [recentOrder, desc(albums.createdAt)],
  rating: [sql`${albums.rating} desc nulls last`, recentOrder],
  title: [titleOrder],
  release_date: [
    sql`${releaseDate} desc nulls last`,
    titleOrder,
  ],
  oldest: [sql`${albums.lastListenedAt} asc nulls last`, asc(albums.createdAt)],
};

export function getPublicCatalog(query: z.infer<typeof catalogQuery>) {
  const { db } = getDatabase();
  const {
    q, artist, genre, releaseType, ratingMin, ratingMax, favorite, explicit, unreleased, releaseYearMin, releaseYearMax,
    releaseFrom, releaseTo, listenedFrom, listenedTo, sort, page, limit, includeListenTo,
  } = query;

  const end = listenedTo && (listenedTo.wholeDay
    ? sql`${listenEvents.listenedAt} < (${listenedTo.date.toISOString()}::timestamptz + interval '24 hours')`
    : lte(listenEvents.listenedAt, listenedTo.date));
  const where = and(
    q || includeListenTo ? publicAlbum : publicListenedAlbum,
    q ? or(
      textMatch(albums.title, q),
      sql`exists (
        select 1 from album_artists aa join artists a on a.id = aa.artist_id
        where aa.album_id = ${albums.id} and ${textMatch(sql`a.name`, q)}
      )`,
      sql`exists (
        select 1 from album_genres ag join genres g on g.id = ag.genre_id
        where ag.album_id = ${albums.id} and ${textMatch(sql`g.name`, q)}
      )`,
    ) : undefined,
    artist.length ? sql`exists (
      select 1 from album_artists aa join artists a on a.id = aa.artist_id
      where aa.album_id = ${albums.id} and ${inArray(sql`a.slug`, artist)}
    )` : undefined,
    genre.length ? sql`exists (
      select 1 from album_genres ag join genres g on g.id = ag.genre_id
      where ag.album_id = ${albums.id} and ${inArray(sql`g.slug`, genre)}
    )` : undefined,
    releaseType === undefined ? undefined : eq(albums.releaseType, releaseType),
    ratingMin === undefined ? undefined : gte(albums.rating, ratingMin),
    ratingMax === undefined ? undefined : lte(albums.rating, ratingMax),
    favorite === undefined ? undefined : eq(albums.favorite, favorite),
    explicit === undefined ? undefined : eq(albums.explicit, explicit),
    unreleased === undefined ? undefined : eq(albums.unreleased, unreleased),
    releaseYearMin === undefined ? undefined : gte(albums.releaseYear, releaseYearMin),
    releaseYearMax === undefined ? undefined : lte(albums.releaseYear, releaseYearMax),
    releaseFrom === undefined ? undefined : sql`rpad(${releaseDate}, 10, '9') >= ${releaseFrom}`,
    releaseTo === undefined ? undefined : sql`${releaseDate} <= ${releaseTo.padEnd(10, "9")}`,
    listenedFrom || listenedTo ? exists(db.select({ id: listenEvents.id }).from(listenEvents).where(and(
      eq(listenEvents.albumId, albums.id),
      listenedFrom && gte(listenEvents.listenedAt, listenedFrom),
      end,
    ))) : undefined,
  );

  return db.transaction(async (tx) => {
    const rows = await tx.select(albumSummaryFields).from(albums).where(where)
      .orderBy(asc(queuedAlbum), ...sortOrders[sort], asc(albums.id)).limit(limit).offset((page - 1) * limit);
    const total = await tx.$count(albums, where);
    return { albums: await withAlbumTaxonomy(tx, rows), total, page, limit };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

export function getPublicAlbum(slug: string, visitorHash: string | null) {
  const { db } = getDatabase();
  return db.transaction(async (tx) => {
    const rows = await tx.select({
      ...albumSummaryFields,
      reviewBody: albums.reviewBody,
      notes: albums.notes,
      recordLabel: albums.recordLabel,
      vinylPressing: sql<{
        discogsId?: string;
        label?: string | null;
        catno?: string | null;
        country?: string | null;
        year?: number | null;
        format?: string | null;
      } | null>`${albums.providerMeta}->'vinylPressing'`,
    })
      .from(albums).where(and(eq(albums.slug, slug), eq(albums.hidden, false)));
    if (!rows.length) return null;

    // In-progress editions can be opened from the queue without publishing their draft.
    const inProgress = rows[0].status === "in_progress";
    if (inProgress) {
      if (!(await getLinkedEditions(tx)).linkedLoggedIds.has(rows[0].id)) return null;
      Object.assign(rows[0], { reviewBody: null, notes: null, rating: null, favorite: false });
    } else if (rows[0].status !== "reviewed") {
      // Never expose unpublished draft review text or notes before an album is reviewed.
      Object.assign(rows[0], { reviewBody: null, notes: null });
    }
    const [album] = await withAlbumTaxonomy(tx, rows);
    const tracklist = await tx.select({
      id: tracks.id, title: tracks.title, position: tracks.position, discNumber: tracks.discNumber, trackNumber: tracks.trackNumber,
      durationMs: tracks.durationMs, explicit: tracks.explicit, highlight: tracks.highlight,
      spotifyId: tracks.spotifyId, previewUrl: tracks.previewUrl, spotifyLiked: tracks.spotifyLiked,
    }).from(tracks).where(eq(tracks.albumId, album.id))
      .orderBy(asc(tracks.discNumber), asc(tracks.trackNumber), asc(tracks.id));
    const history = inProgress ? [] : await tx.select({
      id: listenEvents.id, listenedAt: listenEvents.listenedAt, source: listenEvents.source,
      tracksPlayed: listenEvents.tracksPlayed, totalTracks: listenEvents.totalTracks,
      completionRatio: listenEvents.completionRatio,
    }).from(listenEvents).where(eq(listenEvents.albumId, album.id))
      .orderBy(desc(listenEvents.listenedAt), asc(listenEvents.id));
    const likeState = inProgress ? { likeCount: 0, visitorLiked: false }
      : await readLikeState(tx, { albumId: album.id }, visitorHash);
    return { ...album, tracks: tracklist, listenEvents: history, ...likeState };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

export function getCatalogFacets() {
  const { db } = getDatabase();
  return db.transaction(async (tx) => {
    const artistRows = await tx.selectDistinct(publicArtistFields).from(artists)
      .innerJoin(albumArtists, eq(albumArtists.artistId, artists.id))
      .innerJoin(albums, eq(albumArtists.albumId, albums.id)).where(publicAlbum).orderBy(asc(artists.name), asc(artists.id));
    const genreRows = await tx.selectDistinct(publicGenreFields).from(genres)
      .innerJoin(albumGenres, eq(albumGenres.genreId, genres.id))
      .innerJoin(albums, eq(albumGenres.albumId, albums.id)).where(publicAlbum).orderBy(asc(genres.name), asc(genres.id));
    const releaseTypes = await tx.selectDistinct({ releaseType: albums.releaseType })
      .from(albums).where(publicAlbum).orderBy(asc(albums.releaseType));
    const listenedAt = sql`coalesce(${listenEvents.listenedAt}, ${albums.lastListenedAt})`;
    const [bounds] = await tx.select({
      minRating: min(albums.rating), maxRating: max(albums.rating),
      minReleaseYear: min(albums.releaseYear), maxReleaseYear: max(albums.releaseYear),
      minListenedAt: min(listenedAt).mapWith(albums.lastListenedAt),
      maxListenedAt: max(listenedAt).mapWith(albums.lastListenedAt),
    }).from(albums).leftJoin(listenEvents, eq(listenEvents.albumId, albums.id)).where(publicAlbum);
    const [counts] = await tx.select({
      listened: sql<number>`count(*) filter (where ${listenedAlbum})`.mapWith(Number),
      listenTo: sql<number>`count(*) filter (where ${queuedAlbum})`.mapWith(Number),
    }).from(albums).where(publicAlbum);
    return {
      artists: artistRows, genres: genreRows, releaseTypes: releaseTypes.map((row) => row.releaseType), bounds,
      counts,
    };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

/** Lean SSR facets: only resolves currently active chip labels for visible albums; full option lists load on-demand when Filters opens. */
export function getInitialCatalogFacets(selectedArtists: string[], selectedGenres: string[]) {
  const { db } = getDatabase();
  return db.transaction(async (tx) => {
    const [artistRows, genreRows, releaseTypes] = await Promise.all([
      selectedArtists.length
        ? tx.selectDistinct({ slug: artists.slug, name: artists.name }).from(artists)
            .innerJoin(albumArtists, eq(albumArtists.artistId, artists.id))
            .innerJoin(albums, eq(albumArtists.albumId, albums.id))
            .where(and(publicAlbum, inArray(artists.slug, selectedArtists)))
            .orderBy(asc(artists.name), asc(artists.slug))
        : Promise.resolve([]),
      selectedGenres.length
        ? tx.selectDistinct({ slug: genres.slug, name: genres.name }).from(genres)
            .innerJoin(albumGenres, eq(albumGenres.genreId, genres.id))
            .innerJoin(albums, eq(albumGenres.albumId, albums.id))
            .where(and(publicAlbum, inArray(genres.slug, selectedGenres)))
            .orderBy(asc(genres.name), asc(genres.slug))
        : Promise.resolve([]),
      tx.selectDistinct({ releaseType: albums.releaseType }).from(albums).where(publicAlbum).orderBy(asc(albums.releaseType)),
    ]);
    return {
      artists: artistRows,
      genres: genreRows,
      releaseTypes: releaseTypes.map((row) => row.releaseType),
    };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}
