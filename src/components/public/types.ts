import type { getPublicAlbum, getPublicCatalog } from "@/lib/public-catalog";
import type {
  getListenTo, getPublicArtistDetail, getPublicArtists, getPublicArtistsAtlas,
  getPublicArtistsBrowse, getPublicArtistsMap, getPublicGenreDetail, getPublicGenres,
  getPublicGenresAtlas,
} from "@/lib/public-discovery";
import type { getSimilarAlbums } from "@/lib/similarity";
import type { getHomeHeroStats, getNowPlaying, getRecap, getStats } from "@/lib/stats";

/** The shape a value has after a JSON round trip (Dates become ISO strings). */
export type Json<T> = T extends Date ? string
  : T extends (infer U)[] ? Json<U>[]
    : T extends object ? { [K in keyof T]: Json<T[K]> }
      : T;

export type CatalogPage = Json<Awaited<ReturnType<typeof getPublicCatalog>>>;
export type CatalogAlbum = CatalogPage["albums"][number];
export type CatalogFacets = {
  artists: { slug: string; name: string }[];
  genres: { slug: string; name: string }[];
  releaseTypes: string[];
};
export type AlbumDetailData = Json<NonNullable<Awaited<ReturnType<typeof getPublicAlbum>>>>;
export type SimilarAlbumMatch = Json<NonNullable<Awaited<ReturnType<typeof getSimilarAlbums>>>>[number];

export type PublicArtist = Json<Awaited<ReturnType<typeof getPublicArtists>>>[number];
export type PublicGenre = Json<Awaited<ReturnType<typeof getPublicGenres>>>[number];
export type PublicGenresAtlas = Json<Awaited<ReturnType<typeof getPublicGenresAtlas>>>;
export type CompactGenreCover = { slug: string; title: string; coverPath: string | null; coverUrl: string | null };
export type CompactGenreItem = Omit<PublicGenresAtlas["genres"][number], "covers"> & { covers: CompactGenreCover[] };
export type CompactGenresAtlas = {
  genres: CompactGenreItem[];
  edges: [number, number, number, number][];
  sprite: PublicGenresAtlas["sprite"];
};
export type AtlasGenre = CompactGenreItem;
export type PublicGenreDetail = Json<NonNullable<Awaited<ReturnType<typeof getPublicGenreDetail>>>>;
export type PublicArtistsAtlas = Json<Awaited<ReturnType<typeof getPublicArtistsAtlas>>>;
export type PublicArtistsBrowse = Json<Awaited<ReturnType<typeof getPublicArtistsBrowse>>>;
export type PublicArtistsMap = Json<Awaited<ReturnType<typeof getPublicArtistsMap>>>;
export type BrowseArtist = PublicArtistsBrowse["artists"][number];
export type AtlasArtist = PublicArtistsAtlas["artists"][number];
export type PublicArtistDetail = Json<NonNullable<Awaited<ReturnType<typeof getPublicArtistDetail>>>>;
export type QueueAlbum = Json<Awaited<ReturnType<typeof getListenTo>>>[number];

export type StatsData = Json<Awaited<ReturnType<typeof getStats>>>;
export type HomeHeroStatsData = Json<Awaited<ReturnType<typeof getHomeHeroStats>>>;
export type RecapData = Json<Awaited<ReturnType<typeof getRecap>>>;
export type NowPlayingData = Json<Awaited<ReturnType<typeof getNowPlaying>>>;

export function toJson<T>(value: T): Json<T> {
  return JSON.parse(JSON.stringify(value));
}
