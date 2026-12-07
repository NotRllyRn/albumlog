import { asc, eq } from "drizzle-orm";

import type { getDatabase } from "@/db";
import { albumArtists, artists } from "@/db/schema";
import type { ArtistIdentity } from "@/lib/album-identity";
import type { SpotifyTrack } from "@/lib/spotify";

import { httpsUrl } from "./provider-utils";

export type Database = ReturnType<typeof getDatabase>["db"];
export type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

export class AlbumNotFound extends Error {
  constructor() {
    super("Album not found.");
  }
}

export function albumCredits(db: Database | Transaction, albumId: string) {
  return db.select({ id: artists.id, name: artists.name, role: albumArtists.role })
    .from(albumArtists).innerJoin(artists, eq(albumArtists.artistId, artists.id))
    .where(eq(albumArtists.albumId, albumId)).orderBy(asc(albumArtists.position), asc(artists.id));
}

export function primaryArtist(credits: Awaited<ReturnType<typeof albumCredits>>) {
  return credits.find(({ role }) => role === "primary") ?? credits[0];
}

export function primaryCredits(credits: (ArtistIdentity & { role: string })[]): ArtistIdentity[] {
  const primary = credits.filter(({ role }) => role === "primary");
  return (primary.length ? primary : credits.slice(0, 1)).map(({ artistName, artistSpotifyId }) => ({ artistName, artistSpotifyId }));
}

export async function readCatalogCredits(db: Database | Transaction, albumId?: string) {
  const rows = await db.select({
    albumId: albumArtists.albumId, artistName: artists.name, artistSpotifyId: artists.spotifyId, role: albumArtists.role,
  }).from(albumArtists).innerJoin(artists, eq(albumArtists.artistId, artists.id))
    .where(albumId ? eq(albumArtists.albumId, albumId) : undefined)
    .orderBy(asc(albumArtists.position), asc(artists.id));
  return Map.groupBy(rows, ({ albumId }) => albumId);
}

export function spotifyTrackFields(track: SpotifyTrack) {
  return {
    title: track.name,
    discNumber: track.disc_number,
    trackNumber: track.track_number,
    durationMs: track.duration_ms,
    explicit: track.explicit,
    spotifyId: track.linked_from?.id ?? track.id,
    previewUrl: httpsUrl(track.preview_url) ?? null,
  };
}
