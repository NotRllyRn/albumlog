import { fetchProvider, httpsUrl, matchesName, providerJson, providerText, releaseDate } from "./provider-utils";

type Release = {
  id?: number;
  title?: string;
  year?: string;
  label?: string[];
  cover_image?: string;
  genre?: string[];
  style?: string[];
};

function withoutArtistNumber(title: string) {
  const separator = title.indexOf(" - ");
  if (separator < 0) return title;
  return title.slice(0, separator).replace(/ \(\d+\)$/, "") + title.slice(separator);
}

export async function searchRelease(artist: string, title: string) {
  const { DISCOGS_TOKEN: token, DISCOGS_CONSUMER_KEY: key, DISCOGS_CONSUMER_SECRET: secret } = process.env;
  const authorization = token ? `Discogs token=${token}` : key && secret ? `Discogs key=${key}, secret=${secret}` : undefined;
  if (!authorization) return null;

  const url = new URL("https://api.discogs.com/database/search");
  url.search = new URLSearchParams({ type: "release", artist, release_title: title, per_page: "10" }).toString();
  const response = await fetchProvider(url, { Authorization: authorization, "User-Agent": "albumlog/0.1" });
  const { results } = await providerJson<{ results?: Release[] }>(response);
  const expected = `${artist} - ${title}`;
  const matches = Array.isArray(results)
    ? results.flatMap((item) => {
      const resultTitle = providerText(item?.title);
      if (!resultTitle || !Number.isSafeInteger(item.id) || item.id! <= 0) return [];
      const exact = matchesName(resultTitle, expected);
      return exact || matchesName(withoutArtistNumber(resultTitle), expected) ? [{ item, exact }] : [];
    })
    : [];
  if (!matches.length) return null;
  const year = (item: Release) => releaseDate(item.year)?.length === 4 ? Number(item.year) : undefined;
  matches.sort((left, right) => Number(right.exact) - Number(left.exact) ||
    (year(left.item) ?? Infinity) - (year(right.item) ?? Infinity));
  const { item } = matches[0];
  return {
    discogsId: String(item.id),
    releaseYear: year(item),
    recordLabel: Array.isArray(item.label) ? providerText(item.label[0]) : undefined,
    coverUrl: httpsUrl(item.cover_image),
    tags: [...releaseTags(item.style, 1), ...releaseTags(item.genre, 0.85)],
  };
}

function releaseTags(values: string[] | undefined, weight: number) {
  return (Array.isArray(values) ? values : []).flatMap((value) => {
    const name = providerText(value);
    return name && name.length <= 255 ? [{ name, weight }] : [];
  });
}
