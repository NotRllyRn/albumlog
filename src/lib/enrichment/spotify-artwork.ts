import { CmsError } from "@/lib/cms-api";
import { getSpotifyClient, isSpotifyError, type SpotifyClient } from "@/lib/spotify";

import { httpsUrl, providerText } from "./provider-utils";

function largestImage(artist: Awaited<ReturnType<SpotifyClient["getArtist"]>>) {
  if (!Array.isArray(artist?.images)) return null;
  return [...artist.images].sort((left, right) => (right?.width ?? 0) - (left?.width ?? 0))
    .map((image) => httpsUrl(image?.url)).find((value) => value) ?? null;
}

export async function fetchSpotifyArtistImage(spotifyId: string, spotify?: Pick<SpotifyClient, "getArtist">) {
  if (!/^[0-9a-z]+$/i.test(spotifyId)) return null;
  return largestImage(await (spotify ?? getSpotifyClient()).getArtist(spotifyId));
}

export async function findSpotifyArtistArtwork(
  artist: { spotifyId: string | null; name: string },
  spotify: Pick<SpotifyClient, "getArtist" | "searchArtists"> = getSpotifyClient(),
) {
  if (artist.spotifyId) {
    try {
      return await fetchSpotifyArtistImage(artist.spotifyId, spotify);
    } catch (error) {
      if (isSpotifyError(error) && error.status === 404) return null;
      throw error;
    }
  }

  const name = artist.name.trim();
  const exactName = name.normalize("NFC").toLowerCase();
  const matches = (await spotify.searchArtists(name)).filter((result) =>
    providerText(result?.name)?.normalize("NFC").toLowerCase() === exactName,
  );
  if (matches.length > 1) throw new CmsError("Multiple Spotify artists have this name. Set the Spotify ID and try again.", 409);
  return largestImage(matches[0] ?? null);
}
