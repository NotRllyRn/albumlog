import type { albums } from "@/db/schema";

import {
  type DiscoveryRelease, fetchProvider, matchesName, musicBrainzId, providerJson, providerText, releaseDate, weightedTags,
} from "./provider-utils";

type Group = {
  id?: string;
  title?: string;
  score?: number;
  "first-release-date"?: string;
  "primary-type"?: string;
  "secondary-types"?: string[];
  "artist-credit"?: { name?: string; artist?: { name?: string } }[];
  genres?: { name: string; count?: number }[];
};

let previousRequest = Promise.resolve();
let nextRequestAt = 0;
let queuedRequests = 0;

export async function fetchMusicBrainz(url: URL, accept: string) {
  if (queuedRequests >= 8) throw new Error("MusicBrainz request queue is full.");
  queuedRequests++;
  // Serialize request starts, including concurrent callers within the same web process.
  const start = previousRequest.then(async () => {
    const delay = nextRequestAt - Date.now();
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    const response = fetchProvider(url, { "User-Agent": "albumlog/0.1 (https://github.com/NotRllyRn/albumlog)", Accept: accept });
    nextRequestAt = Date.now() + 1_100;
    queuedRequests--;
    return { response };
  });
  previousRequest = start.then(() => {});
  return (await start).response;
}

async function request<T>(path: string, query: Record<string, string>) {
  const url = new URL(`https://musicbrainz.org/ws/2/release-group${path}`);
  url.search = new URLSearchParams({ ...query, fmt: "json" }).toString();
  const response = await fetchMusicBrainz(url, "application/json");
  return response.status === 404 ? null : providerJson<T>(response);
}

function literal(value: string) {
  return '"' + value.replaceAll("\\", "\\\\").replaceAll('"', '\\"') + '"';
}

function typeOf(group: Group): typeof albums.$inferSelect.releaseType | undefined {
  const secondary = group["secondary-types"];
  if (secondary?.includes("Compilation")) return "compilation";
  if (secondary?.includes("Live")) return "live";
  switch (group["primary-type"]) {
    case "Album": return "album";
    case "EP": return "ep";
    case "Single": return "single";
    case undefined: return undefined;
    default: return "other";
  }
}

function release(group: Group) {
  const mbid = musicBrainzId(group.id);
  if (!mbid) return null;
  const date = releaseDate(group["first-release-date"]);
  return {
    mbid,
    releaseDate: date,
    releaseYear: date ? Number(date.slice(0, 4)) : undefined,
    releaseType: typeOf(group),
    genres: weightedTags(Array.isArray(group.genres) ? group.genres : []).filter(({ weight }) => weight > 0),
  };
}

function byArtist(group: Group, artist: string) {
  const firstCredit = group["artist-credit"]?.[0];
  return matchesName(firstCredit?.name, artist) || matchesName(firstCredit?.artist?.name, artist);
}

async function search(query: string) {
  const data = await request<{ "release-groups"?: Group[] }>("", { query, limit: "12" });
  return Array.isArray(data?.["release-groups"]) ? data["release-groups"] : [];
}

export async function searchReleaseGroup(artist: string, title: string) {
  const groups = await search(`releasegroup:${literal(title)} AND artist:${literal(artist)}`);
  const exact = groups.filter((group) => matchesName(group.title, title) && byArtist(group, artist) && musicBrainzId(group.id))
    .sort((left, right) => (right.score ?? 0) - (left.score ?? 0));
  if (!exact.length) return null;
  const first = release(exact[0])!;
  // An artist can reuse a title for unrelated releases. Leave tied matches unresolved.
  if (exact[1] && (exact[0].score ?? 0) === (exact[1].score ?? 0) && first.mbid !== musicBrainzId(exact[1].id)) return null;
  return first;
}

export async function getReleaseGroup(mbid: string) {
  const id = musicBrainzId(mbid);
  if (!id) return null;
  const group = await request<Group>(`/${id}`, { inc: "tags+genres" });
  return group && musicBrainzId(group.id) === id ? release(group) : null;
}

export async function findArtistReleases(artist: string): Promise<DiscoveryRelease[]> {
  const groups = await search(`artist:${literal(artist)} AND (primarytype:album OR primarytype:ep)`);
  return groups.filter((group) => byArtist(group, artist)).flatMap((group) => {
    const title = providerText(group.title);
    const mbid = musicBrainzId(group.id);
    if (!title || !mbid) return [];
    return [{ title, artistName: artist, mbid, externalUrl: `https://musicbrainz.org/release-group/${mbid}` }];
  }).slice(0, 5);
}
