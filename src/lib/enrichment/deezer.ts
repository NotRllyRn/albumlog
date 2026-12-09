import { fetchProvider, identity, matchesName, providerJson, providerText } from "./provider-utils";

type DeezerSearchAlbum = {
  id?: number;
  title?: string;
  nb_tracks?: number;
  artist?: { name?: string };
};

type DeezerTrack = {
  id?: number;
  title?: string;
  title_short?: string;
  rank?: number;
  track_position?: number;
  disk_number?: number;
};

type DeezerAlbumDetail = {
  id?: number;
  title?: string;
  fans?: number;
  nb_tracks?: number;
  artist?: { name?: string };
  tracks?: { data?: DeezerTrack[] };
  error?: { code?: number; message?: string };
};

export type DeezerTrackPopularity = {
  title: string;
  rank: number;
  position: number;
  discNumber?: number;
};

export type DeezerAlbumPopularity = {
  deezerId: number;
  deezerFans: number | undefined;
  tracks: DeezerTrackPopularity[];
};

const editionSuffix = /\s*(?:[\[(](?:deluxe|expanded|special|collector'?s?|anniversary|super deluxe|remaster(?:ed)?|bonus|explicit|clean|edition|version|mono|stereo|live|feat\.?[^)\]]*)[^)\]]*[\])]|-\s*(?:remaster(?:ed)?|deluxe|bonus|single|ep|live|explicit|clean).*)$/i;

function stripEdition(value: string) {
  let current = value.trim();
  for (let i = 0; i < 3; i++) {
    const next = current.replace(editionSuffix, "").trim();
    if (next === current || !next) break;
    current = next;
  }
  return current;
}

function titleMatchScore(candidate: string | undefined, expected: string): number {
  const clean = providerText(candidate);
  if (!clean) return 0;
  if (matchesName(clean, expected)) return 3;
  const candBase = identity(stripEdition(clean));
  const expBase = identity(stripEdition(expected));
  if (candBase && expBase && candBase === expBase) return 2;
  if (candBase && expBase && (candBase.includes(expBase) || expBase.includes(candBase))) {
    const ratio = Math.min(candBase.length, expBase.length) / Math.max(candBase.length, expBase.length);
    if (ratio >= 0.65) return 1;
  }
  return 0;
}

function nonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 2_147_483_647) {
    return undefined;
  }
  return value;
}

async function searchAlbums(query: string): Promise<DeezerSearchAlbum[]> {
  const url = new URL("https://api.deezer.com/search/album");
  url.search = new URLSearchParams({ q: query, limit: "10" }).toString();
  const response = await fetchProvider(url);
  const payload = await providerJson<{ data?: DeezerSearchAlbum[]; error?: { code?: number; message?: string } }>(response);
  if (payload.error?.code === 4) {
    throw new Error("Deezer rate limit reached.");
  }
  if (payload.error) return [];
  return Array.isArray(payload.data) ? payload.data : [];
}

function pickBestAlbum(candidates: DeezerSearchAlbum[], artist: string, album: string): DeezerSearchAlbum | null {
  let best: { item: DeezerSearchAlbum; score: number } | null = null;
  for (const item of candidates) {
    if (typeof item.id !== "number" || !Number.isInteger(item.id) || item.id <= 0) continue;
    const artistMatched = matchesName(item.artist?.name, artist) ||
      titleMatchScore(item.artist?.name, artist) >= 2;
    if (!artistMatched) continue;
    const titleScore = titleMatchScore(item.title, album);
    if (titleScore === 0) continue;
    if (!best || titleScore > best.score) {
      best = { item, score: titleScore };
    }
  }
  return best?.item ?? null;
}

export async function getAlbumPopularity(artist: string, album: string): Promise<DeezerAlbumPopularity | null> {
  const cleanArtist = providerText(artist);
  const cleanAlbum = providerText(album);
  if (!cleanArtist || !cleanAlbum) return null;

  const queries = [
    `artist:"${cleanArtist.replaceAll('"', "")}" album:"${cleanAlbum.replaceAll('"', "")}"`,
    `${cleanArtist} ${stripEdition(cleanAlbum)}`,
  ];

  let match: DeezerSearchAlbum | null = null;
  for (const query of queries) {
    const candidates = await searchAlbums(query);
    match = pickBestAlbum(candidates, cleanArtist, cleanAlbum);
    if (match) break;
  }
  if (!match?.id) return null;

  const detailUrl = new URL(`https://api.deezer.com/album/${match.id}`);
  const response = await fetchProvider(detailUrl);
  const detail = await providerJson<DeezerAlbumDetail>(response);
  if (detail.error?.code === 4) throw new Error("Deezer rate limit reached.");
  if (detail.error || typeof detail.id !== "number") return null;

  const rawTracks = Array.isArray(detail.tracks?.data) ? detail.tracks.data : [];
  const tracks: DeezerTrackPopularity[] = [];
  for (let i = 0; i < rawTracks.length; i++) {
    const track = rawTracks[i];
    const title = providerText(track?.title) ?? providerText(track?.title_short);
    const rank = nonNegativeInt(track?.rank);
    if (!title || rank === undefined) continue;
    tracks.push({
      title,
      rank,
      position: nonNegativeInt(track?.track_position) ?? i + 1,
      discNumber: nonNegativeInt(track?.disk_number),
    });
  }

  return {
    deezerId: detail.id,
    deezerFans: nonNegativeInt(detail.fans),
    tracks,
  };
}

export function matchDeezerTrackRanks(
  albumTracks: ReadonlyArray<{ id: string; title: string; discNumber: number; trackNumber: number }>,
  deezerTracks: ReadonlyArray<DeezerTrackPopularity>,
): Map<string, number> {
  const matched = new Map<string, number>();
  if (!albumTracks.length || !deezerTracks.length) return matched;

  const usedDeezer = new Set<number>();

  // Pass 1: exact normalized title match
  for (const track of albumTracks) {
    const expected = identity(track.title);
    if (!expected) continue;
    const index = deezerTracks.findIndex((dt, idx) => !usedDeezer.has(idx) && identity(dt.title) === expected);
    if (index !== -1) {
      matched.set(track.id, deezerTracks[index].rank);
      usedDeezer.add(index);
    }
  }

  // Pass 2: edition/remaster-stripped title match
  for (const track of albumTracks) {
    if (matched.has(track.id)) continue;
    const expected = identity(stripEdition(track.title));
    if (!expected) continue;
    const index = deezerTracks.findIndex((dt, idx) => !usedDeezer.has(idx) && identity(stripEdition(dt.title)) === expected);
    if (index !== -1) {
      matched.set(track.id, deezerTracks[index].rank);
      usedDeezer.add(index);
    }
  }

  // Pass 3: positional fallback when ordered tracklists align cleanly
  if (matched.size < albumTracks.length && albumTracks.length === deezerTracks.length) {
    const ordered = [...albumTracks].sort((a, b) => a.discNumber - b.discNumber || a.trackNumber - b.trackNumber);
    for (let i = 0; i < ordered.length; i++) {
      const track = ordered[i];
      if (matched.has(track.id) || usedDeezer.has(i)) continue;
      matched.set(track.id, deezerTracks[i].rank);
      usedDeezer.add(i);
    }
  }

  return matched;
}
