import { getSpotifyClient, type SpotifyClient } from "@/lib/spotify";

import { httpsUrl } from "./provider-utils";

export async function fetchSpotifyArtistImage(spotifyId: string, spotify?: Pick<SpotifyClient, "getArtist">) {
  if (!/^[0-9a-z]+$/i.test(spotifyId)) return null;
  const artist = await (spotify ?? getSpotifyClient()).getArtist(spotifyId);
  if (!Array.isArray(artist?.images)) return null;
  return [...artist.images].sort((left, right) => (right?.width ?? 0) - (left?.width ?? 0))
    .map((image) => httpsUrl(image?.url)).find((value) => value) ?? null;
}
