export const aliasedTrackPattern = "alias:%";
export const livePlaybackKey = "live_playback";

export type ActiveProgressEdition = { edition: string; totalTracks: number | null };

export function aliasedTrackPrefix(spotifyAlbumId: string) {
  return `alias:${Buffer.from(spotifyAlbumId).toString("hex")}:`;
}

export function splitProgressTrackId(trackSpotifyId?: string) {
  const edition = /^alias:[0-9a-f]+:/.exec(trackSpotifyId ?? "")?.[0] ?? "";
  return { edition, spotifyId: trackSpotifyId?.slice(edition.length) };
}

export function activeProgressEdition(value: unknown, albumId: string): ActiveProgressEdition | undefined {
  if (!value || typeof value !== "object" || !("cursor" in value)) return;
  if ("albumId" in value && value.albumId !== albumId) return;
  const { cursor } = value;
  if (!cursor || typeof cursor !== "object" || !("albumId" in cursor) || cursor.albumId !== albumId) return;
  const edition = "aliased" in cursor && cursor.aliased === true &&
    "spotifyAlbumId" in cursor && typeof cursor.spotifyAlbumId === "string" ? aliasedTrackPrefix(cursor.spotifyAlbumId) : "";
  const totalTracks = "totalTracks" in cursor && typeof cursor.totalTracks === "number" &&
    Number.isInteger(cursor.totalTracks) && cursor.totalTracks > 0 ? cursor.totalTracks : null;
  return { edition, totalTracks };
}
