import { fetchProvider, httpsUrl, matchesName, providerJson, providerText, releaseDate } from "./provider-utils";

type MusicAlbum = { id?: string; attributes?: {
  artistName?: string; name?: string; releaseDate?: string; genreNames?: string[]; artwork?: { url?: string };
} };
type ItunesAlbum = {
  artistName?: string; collectionName?: string; collectionId?: number; releaseDate?: string;
  primaryGenreName?: string; artworkUrl100?: string;
};

function albumInfo(
  appleMusicId: string, date: unknown, artwork: unknown, genres: unknown[],
) {
  return {
    appleMusicId,
    releaseDate: releaseDate(providerText(date)?.slice(0, 10)),
    coverUrl: httpsUrl(providerText(artwork)?.replaceAll("{w}", "1000").replaceAll("{h}", "1000")
      .replace(/\/\d+x\d+(?:bb)?(?=\.[a-z]+(?:[?#]|$))/i, "/1000x1000bb")),
    tags: genres.flatMap((value) => {
      const name = providerText(value);
      return name && name.length <= 255 && !matchesName(name, "music") ? [{ name, weight: 1 }] : [];
    }),
  };
}

async function searchCatalog(artist: string, title: string, token: string) {
  const url = new URL("https://api.music.apple.com/v1/catalog/us/search");
  url.search = new URLSearchParams({ term: `${artist} ${title}`, types: "albums", limit: "12" }).toString();
  const response = await fetchProvider(url, { Authorization: `Bearer ${token}` });
  const { results } = await providerJson<{ results?: { albums?: { data?: MusicAlbum[] } } }>(response);
  const data = results?.albums?.data;
  const album = Array.isArray(data) ? data.find((item) =>
    providerText(item?.id) && matchesName(item.attributes?.artistName, artist) && matchesName(item.attributes?.name, title),
  ) : undefined;
  if (!album?.id || !album.attributes) return null;
  const { releaseDate, artwork, genreNames } = album.attributes;
  return albumInfo(album.id, releaseDate, artwork?.url, Array.isArray(genreNames) ? genreNames : []);
}

export async function searchRelease(artist: string, title: string) {
  const token = process.env.APPLE_MUSIC_TOKEN;
  if (token) {
    // The public search still works when a developer token expires or the catalog has no match.
    const catalog = await searchCatalog(artist, title, token).catch(() => null);
    if (catalog) return catalog;
  }

  const url = new URL("https://itunes.apple.com/search");
  url.search = new URLSearchParams({ entity: "album", term: `${artist} ${title}`, limit: "12" }).toString();
  const response = await fetchProvider(url);
  const { results } = await providerJson<{ results?: ItunesAlbum[] }>(response);
  const album = Array.isArray(results) ? results.find((item) =>
    Number.isSafeInteger(item?.collectionId) && matchesName(item.artistName, artist) && matchesName(item.collectionName, title),
  ) : undefined;
  return album?.collectionId
    ? albumInfo(String(album.collectionId), album.releaseDate, album.artworkUrl100, [album.primaryGenreName])
    : null;
}
