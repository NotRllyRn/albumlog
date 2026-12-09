import type { getCatalogFacets, getPublicAlbum, getPublicCatalog } from "@/lib/public-catalog";
import type { getListenTo, getPublicArtists, getPublicGenres } from "@/lib/public-discovery";
import type { getSimilarAlbums } from "@/lib/similarity";
import type { getNowPlaying, getRecap, getStats } from "@/lib/stats";

/** The shape a value has after a JSON round trip (Dates become ISO strings). */
export type Json<T> = T extends Date ? string
  : T extends (infer U)[] ? Json<U>[]
    : T extends object ? { [K in keyof T]: Json<T[K]> }
      : T;

export type CatalogPage = Json<Awaited<ReturnType<typeof getPublicCatalog>>>;
export type CatalogAlbum = CatalogPage["albums"][number];
export type CatalogFacets = Json<Awaited<ReturnType<typeof getCatalogFacets>>>;
export type AlbumDetailData = Json<NonNullable<Awaited<ReturnType<typeof getPublicAlbum>>>>;
export type SimilarAlbumMatch = Json<NonNullable<Awaited<ReturnType<typeof getSimilarAlbums>>>>[number];

export type PublicArtist = Json<Awaited<ReturnType<typeof getPublicArtists>>>[number];
export type PublicGenre = Json<Awaited<ReturnType<typeof getPublicGenres>>>[number];
export type QueueAlbum = Json<Awaited<ReturnType<typeof getListenTo>>>[number];

export type StatsData = Json<Awaited<ReturnType<typeof getStats>>>;
export type RecapData = Json<Awaited<ReturnType<typeof getRecap>>>;
export type NowPlayingData = Json<Awaited<ReturnType<typeof getNowPlaying>>>;

export function toJson<T>(value: T): Json<T> {
  return JSON.parse(JSON.stringify(value));
}
