import { fetchProvider, httpsUrl, matchesName, providerJson, providerText, releaseDate } from "./provider-utils";

type Release = {
  id?: number;
  title?: string;
  year?: string;
  cover_image?: string;
  genre?: string[];
  style?: string[];
};

export async function searchRelease(artist: string, title: string) {
  const token = process.env.DISCOGS_TOKEN;
  if (!token) return null;

  const url = new URL("https://api.discogs.com/database/search");
  url.search = new URLSearchParams({ type: "release", artist, release_title: title, per_page: "10" }).toString();
  const response = await fetchProvider(url, { Authorization: `Discogs token=${token}`, "User-Agent": "albumlog/0.1" });
  const { results } = await providerJson<{ results?: Release[] }>(response);
  const matches = Array.isArray(results)
    ? results.filter((item) => matchesName(item?.title, `${artist} - ${title}`) &&
      Number.isSafeInteger(item.id) && item.id! > 0)
    : [];
  if (!matches.length) return null;
  // Discogs indexes editions individually, so prefer the earliest dated match.
  const year = (item: Release) => releaseDate(item.year)?.length === 4 ? Number(item.year) : undefined;
  matches.sort((left, right) => (year(left) ?? Infinity) - (year(right) ?? Infinity));
  const item = matches[0];
  return {
    discogsId: String(item.id),
    releaseYear: year(item),
    coverUrl: httpsUrl(item.cover_image),
    tags: [...(Array.isArray(item.style) ? item.style : []), ...(Array.isArray(item.genre) ? item.genre : [])]
      .flatMap((value) => {
        const name = providerText(value);
        return name && name.length <= 255 ? [{ name, weight: 1 }] : [];
      }),
  };
}
