import { and, asc, eq, inArray, or, sql } from "drizzle-orm";

import { albumArtists, albumGenres, albums, artists, genres } from "@/db/schema";
import type { Database, Transaction } from "@/lib/enrichment/catalog";

export const listenedAlbum = inArray(albums.status, ["reviewed", "pending_review"]);
export const queuedAlbum = eq(albums.status, "listen_to");
export const publicAlbum = and(eq(albums.hidden, false), or(listenedAlbum, queuedAlbum))!;
export const publicListenedAlbum = and(eq(albums.hidden, false), listenedAlbum)!;

export const albumSummaryFields = {
  id: albums.id,
  slug: albums.slug,
  title: albums.title,
  sortTitle: albums.sortTitle,
  status: albums.status,
  rating: albums.rating,
  favorite: albums.favorite,
  releaseType: albums.releaseType,
  releaseDate: albums.releaseDate,
  releaseYear: albums.releaseYear,
  explicit: albums.explicit,
  unreleased: albums.unreleased,
  totalTracks: albums.totalTracks,
  lengthMs: albums.lengthMs,
  coverUrl: albums.coverUrl,
  coverPath: albums.coverPath,
  spotifyId: albums.spotifyId,
  spotifyUrl: albums.spotifyUrl,
  lastfmUrl: albums.lastfmUrl,
  lastfmListeners: sql<string | null>`${albums.lastfmListeners}::text`,
  lastfmPlaycount: sql<string | null>`${albums.lastfmPlaycount}::text`,
  deezerFans: albums.deezerFans,
  listenCount: albums.listenCount,
  firstListenedAt: albums.firstListenedAt,
  lastListenedAt: albums.lastListenedAt,
};

export const publicArtistFields = {
  id: artists.id, slug: artists.slug, name: artists.name, imageUrl: artists.imageUrl, imagePath: artists.imagePath,
};
export const publicGenreFields = {
  id: genres.id, slug: genres.slug, name: genres.name, colorToken: genres.colorToken,
};

export async function withAlbumTaxonomy<T extends { id: string }>(db: Database | Transaction, rows: T[]) {
  const ids = [...new Set(rows.map(({ id }) => id))];
  if (!ids.length) return [];

  const [credits, tags] = await Promise.all([
    db.select({ albumId: albumArtists.albumId, artist: { ...publicArtistFields, role: albumArtists.role } })
      .from(albumArtists).innerJoin(artists, eq(albumArtists.artistId, artists.id))
      .where(inArray(albumArtists.albumId, ids)).orderBy(asc(albumArtists.position), asc(artists.id)),
    db.select({ albumId: albumGenres.albumId, genre: { ...publicGenreFields, weight: albumGenres.weight } })
      .from(albumGenres).innerJoin(genres, eq(albumGenres.genreId, genres.id))
      .where(inArray(albumGenres.albumId, ids)).orderBy(asc(genres.name), asc(genres.id)),
  ]);

  const artistsByAlbum = Map.groupBy(credits, (credit) => credit.albumId);
  const genresByAlbum = Map.groupBy(tags, (tag) => tag.albumId);
  return rows.map((album) => ({
    ...album,
    artists: artistsByAlbum.get(album.id)?.map(({ artist }) => artist) ?? [],
    genres: genresByAlbum.get(album.id)?.map(({ genre }) => genre) ?? [],
  }));
}
