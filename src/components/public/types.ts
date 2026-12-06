import type { getCatalogFacets, getPublicAlbum, getPublicCatalog } from "@/lib/public-catalog";
import type { getListenTo, getPublicArtists, getPublicGenres } from "@/lib/public-discovery";

/** The shape a value has after a JSON round trip (Dates become ISO strings). */
export type Json<T> = T extends Date ? string
  : T extends (infer U)[] ? Json<U>[]
    : T extends object ? { [K in keyof T]: Json<T[K]> }
      : T;

export type CatalogPage = Json<Awaited<ReturnType<typeof getPublicCatalog>>>;
export type CatalogAlbum = CatalogPage["albums"][number];
export type CatalogFacets = Json<Awaited<ReturnType<typeof getCatalogFacets>>>;
export type AlbumDetailData = Json<NonNullable<Awaited<ReturnType<typeof getPublicAlbum>>>>;

export type PublicArtist = Json<Awaited<ReturnType<typeof getPublicArtists>>>[number];
export type PublicGenre = Json<Awaited<ReturnType<typeof getPublicGenres>>>[number];
export type QueueAlbum = Json<Awaited<ReturnType<typeof getListenTo>>>[number];

export function toJson<T>(value: T): Json<T> {
  return JSON.parse(JSON.stringify(value));
}
