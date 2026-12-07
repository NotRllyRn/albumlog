import { CmsError } from "@/lib/cms-api";
import { getSpotifyClient, isSpotifyError, type SpotifyClient } from "@/lib/spotify";

import { httpsUrl, providerText } from "./provider-utils";

type ArtistIdentity = { spotifyId: string | null; name: string };
type LinkedArtist = { spotifyId: string; albumSpotifyId: string };
type ArtworkResolution = { imageUrl: string | null; spotifyId: string | null; albumSpotifyId?: string };

export async function* linkedSpotifyArtistMatches(
  artist: ArtistIdentity,
  spotify: Pick<SpotifyClient, "getAlbum">,
  linkedAlbumSpotifyIds: string[],
): AsyncGenerator<LinkedArtist | null> {
  const exactName = artist.name.trim().normalize("NFC").toLowerCase();
  for (const albumSpotifyId of linkedAlbumSpotifyIds.slice(0, 5)) {
    if (!/^[0-9a-z]+$/i.test(albumSpotifyId)) continue;
    try {
      const album = await spotify.getAlbum(albumSpotifyId);
      const matches = (album?.artists ?? []).filter((credit) =>
        providerText(credit?.name)?.normalize("NFC").toLowerCase() === exactName,
      );
      if (matches.length > 1) {
        // A collision makes name search unsafe even if it returns only one artist.
        yield null;
        return;
      }
      const [match] = matches;
      if (match?.id && /^[0-9a-z]+$/i.test(match.id)) yield { spotifyId: match.id, albumSpotifyId };
    } catch (error) {
      if (isSpotifyError(error) && error.status === 404) continue;
      throw error;
    }
  }
}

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
  artist: ArtistIdentity,
  spotify: Pick<SpotifyClient, "getArtist" | "searchArtists"> & Partial<Pick<SpotifyClient, "getAlbum">> = getSpotifyClient(),
  linkedAlbumSpotifyIds: string[] = [],
): Promise<string | null> {
  const resolved = await resolveSpotifyArtistArtwork(artist, spotify, linkedAlbumSpotifyIds);
  return resolved.imageUrl;
}

export async function resolveSpotifyArtistArtwork(
  artist: ArtistIdentity,
  spotify: Pick<SpotifyClient, "getArtist" | "searchArtists"> & Partial<Pick<SpotifyClient, "getAlbum">> = getSpotifyClient(),
  linkedAlbumSpotifyIds: string[] = [],
): Promise<ArtworkResolution> {
  const lookupById = async (id: string) => {
    try {
      return { imageUrl: await fetchSpotifyArtistImage(id, spotify), spotifyId: id };
    } catch (error) {
      if (isSpotifyError(error) && error.status === 404) return { imageUrl: null, spotifyId: null };
      throw error;
    }
  };

  if (artist.spotifyId) return lookupById(artist.spotifyId);

  const name = artist.name.trim();
  const exactName = name.normalize("NFC").toLowerCase();

  // Prefer resolving the exact Spotify artist ID from the artist's linked albums instead of guessing by name.
  if (spotify.getAlbum && linkedAlbumSpotifyIds.length > 0) {
    for await (const match of linkedSpotifyArtistMatches(artist, { getAlbum: spotify.getAlbum.bind(spotify) }, linkedAlbumSpotifyIds)) {
      if (!match) return { imageUrl: null, spotifyId: null };
      const found = await lookupById(match.spotifyId);
      if (found.spotifyId) return { ...found, albumSpotifyId: match.albumSpotifyId };
    }
  }

  const matches = (await spotify.searchArtists(name)).filter((result) =>
    providerText(result?.name)?.normalize("NFC").toLowerCase() === exactName,
  );
  if (matches.length > 1) throw new CmsError("Multiple Spotify artists have this name. Set the Spotify ID and try again.", 409);
  const picked = matches[0] ?? null;
  return { imageUrl: largestImage(picked), spotifyId: picked?.id ?? null };
}
