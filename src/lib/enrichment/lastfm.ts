import { bundledGenreAllowlist, canonicalizeGenre } from "./canonical-genres";
import {
  type DiscoveryRelease, fetchProvider, httpsUrl, matchesName, musicBrainzId, providerJson, providerText, weightedTags,
} from "./provider-utils";

const placeholderImage = /\/(?:2a96cbd8b46e442fc41c2b86b821562f|4128a6eb29f94943c9d206c08e625904)\./i;
type Image = { "#text"?: string };
type Artist = { name?: string; mbid?: string; match?: string | number };
type Album = {
  name?: string;
  artist?: string | Artist;
  mbid?: string;
  listeners?: string | number;
  playcount?: string | number;
  url?: string;
  image?: Image[];
  tags?: { tag?: { name: string; count?: string | number }[] };
  match?: string | number;
};

async function request<T>(method: string, query: Record<string, string>) {
  const key = process.env.LASTFM_API_KEY;
  if (!key) return null;
  const url = new URL("https://ws.audioscrobbler.com/2.0/");
  url.search = new URLSearchParams({ ...query, method, api_key: key, format: "json" }).toString();
  const response = await fetchProvider(url);
  const payload = await providerJson<T & { error?: number }>(response);
  if (payload.error === 6) return null;
  if (payload.error) throw new Error("Last.fm rejected the request.");
  return payload;
}

function cover(image?: Image[]) {
  return Array.isArray(image) ? [...image].reverse().map((entry) => httpsUrl(entry?.["#text"]))
    .find((url) => url && !placeholderImage.test(url)) : undefined;
}

function playcount(value: Album["playcount"]) {
  if ((typeof value !== "string" && typeof value !== "number") || !/^\d{1,19}$/.test(String(value))) return undefined;
  const count = BigInt(value);
  return count <= 9_223_372_036_854_775_807n ? count : undefined;
}

function score(value: Artist["match"]) {
  if (value === undefined || value === "") return undefined;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 && number <= 1 ? number : undefined;
}

export async function getAlbumInfo(artist: string, album: string, allowlist = bundledGenreAllowlist) {
  const result = (await request<{ album?: Album }>("album.getInfo", { artist, album }))?.album;
  const artistName = typeof result?.artist === "string" ? result.artist : result?.artist?.name;
  if (!result || !matchesName(result.name, album) || !matchesName(artistName, artist)) return null;

  const tags = Array.isArray(result.tags?.tag) ? result.tags.tag : [];
  const listeners = playcount(result.listeners);
  const totalPlays = playcount(result.playcount);
  return {
    tags: weightedTags(tags.flatMap((tag) => {
      const raw = providerText(tag?.name);
      const name = raw && canonicalizeGenre(raw, allowlist);
      return name ? [{ ...tag, name }] : [];
    })),
    coverUrl: cover(result.image),
    lastfmListeners: listeners,
    lastfmPlaycount: totalPlays ?? listeners,
    lastfmUrl: httpsUrl(result.url),
    mbid: musicBrainzId(result.mbid),
  };
}

export async function getTrackInfo(artist: string, track: string) {
  const result = (await request<{ track?: { name?: string; artist?: { name?: string } | string; listeners?: string | number; playcount?: string | number } }>(
    "track.getInfo",
    { artist, track, autocorrect: "1" },
  ))?.track;
  if (!result) return null;
  const lastfmListeners = playcount(result.listeners);
  const lastfmPlaycount = playcount(result.playcount);
  if (lastfmListeners === undefined && lastfmPlaycount === undefined) return null;
  return { lastfmListeners, lastfmPlaycount };
}

function discoveryAlbums(items: Album[] | undefined, fallbackArtist?: string): DiscoveryRelease[] {
  if (!Array.isArray(items)) return [];
  return items.flatMap((album) => {
    const title = providerText(album?.name);
    const artist = album?.artist;
    const artistName = providerText(typeof artist === "string" ? artist : artist?.name) ?? fallbackArtist;
    if (!title || !artistName || /^(?:\(null\)|\[unknown\])$/i.test(title)) return [];
    return [{
      title, artistName, mbid: musicBrainzId(album.mbid), coverUrl: cover(album.image),
      externalUrl: httpsUrl(album.url), similarityScore: score(album.match),
    }];
  });
}

export async function getSimilarArtists(artist: string) {
  const result = await request<{ similarartists?: { artist?: Artist[] } }>("artist.getSimilar", { artist, limit: "5" });
  const items = result?.similarartists?.artist;
  if (!Array.isArray(items)) return [];
  return items.flatMap((item) => {
    const name = providerText(item?.name);
    return name ? [{ name, similarityScore: score(item.match) }] : [];
  });
}

export async function getTopAlbums(artist: string) {
  const result = await request<{ topalbums?: { album?: Album[] } }>("artist.getTopAlbums", { artist, limit: "5" });
  return discoveryAlbums(result?.topalbums?.album, artist);
}
