import { parseVinylSide } from "@/lib/vinyl-sides";

import { fetchProvider, httpsUrl, matchesName, providerJson, providerText, releaseDate } from "./provider-utils";

type Release = {
  id?: number;
  title?: string;
  year?: string | number;
  country?: string;
  label?: string[];
  catno?: string;
  format?: string[];
  cover_image?: string;
  thumb?: string;
  genre?: string[];
  style?: string[];
};

type DiscogsArtistCredit = {
  name?: string;
  anv?: string;
  join?: string;
  role?: string;
};

type DiscogsTrackItem = {
  position?: string;
  type_?: string;
  title?: string;
  duration?: string;
  sub_tracks?: DiscogsTrackItem[];
};

type DiscogsReleaseResponse = {
  id?: number;
  title?: string;
  year?: number;
  released?: string;
  country?: string;
  master_id?: number;
  artists?: DiscogsArtistCredit[];
  artists_sort?: string;
  labels?: Array<{ name?: string; catno?: string }>;
  formats?: Array<{ name?: string; qty?: string; descriptions?: string[] }>;
  images?: Array<{ type?: string; uri?: string; uri150?: string }>;
  thumb?: string;
  genres?: string[];
  styles?: string[];
  tracklist?: DiscogsTrackItem[];
};

export type DiscogsSearchCandidate = {
  discogsId: string;
  title: string;
  artist: string;
  fullTitle: string;
  year: number | null;
  country: string | null;
  label: string | null;
  catno: string | null;
  format: string[];
  coverUrl: string | null;
  thumbUrl: string | null;
};

export type DiscogsParsedTrack = {
  position: string | null;
  discNumber: number;
  trackNumber: number;
  title: string;
  durationMs: number | null;
};

export type DiscogsReleaseDetail = {
  discogsId: string;
  masterId: string | null;
  title: string;
  artists: string[];
  releaseYear: number | null;
  originalReleaseYear: number | null;
  releaseDate: string | null;
  releaseType: "album" | "ep" | "single" | "compilation" | "live" | "other";
  country: string | null;
  recordLabel: string | null;
  catno: string | null;
  formatSummary: string | null;
  coverUrl: string | null;
  genres: Array<{ name: string; weight: number }>;
  tracks: DiscogsParsedTrack[];
};

const discogsUserAgent = "albumlog/0.1";

function discogsAuthorization(): string | undefined {
  const { DISCOGS_TOKEN: token, DISCOGS_CONSUMER_KEY: key, DISCOGS_CONSUMER_SECRET: secret } = process.env;
  return token ? `Discogs token=${token}` : key && secret ? `Discogs key=${key}, secret=${secret}` : undefined;
}

export function discogsConfigured(): boolean {
  return Boolean(discogsAuthorization());
}

export function cleanDiscogsArtist(name: string): string {
  return name.replace(/\s+\(\d+\)$/, "").replace(/\*+$/, "").trim();
}

function withoutArtistNumber(title: string) {
  const separator = title.indexOf(" - ");
  if (separator < 0) return title;
  return title.slice(0, separator).replace(/ \(\d+\)$/, "") + title.slice(separator);
}

function splitSearchTitle(fullTitle: string): { artist: string; title: string } {
  const separator = fullTitle.indexOf(" - ");
  if (separator < 0) return { artist: "", title: fullTitle.trim() };
  return {
    artist: cleanDiscogsArtist(fullTitle.slice(0, separator)),
    title: fullTitle.slice(separator + 3).trim(),
  };
}

function parseYear(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value) && value >= 1900 && value <= 2100) return value;
  const text = releaseDate(value);
  if (text && text.length >= 4) {
    const num = Number(text.slice(0, 4));
    if (Number.isInteger(num) && num >= 1900 && num <= 2100) return num;
  }
  return null;
}

export function parseDiscogsReleaseId(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const bracket = /^\[r(\d+)\]$/i.exec(trimmed);
  if (bracket) return bracket[1];
  const urlMatch = /discogs\.com\/(?:[a-z]{2}\/)?release\/(\d+)/i.exec(trimmed);
  if (urlMatch) return urlMatch[1];
  if (/^\d{4,12}$/.test(trimmed)) return trimmed;
  return null;
}

export function parseDiscogsDurationMs(value: unknown): number | null {
  const text = providerText(value);
  if (!text) return null;
  const parts = text.split(":").map((part) => Number(part));
  if (parts.length < 2 || parts.length > 3 || parts.some((n) => !Number.isFinite(n) || n < 0)) return null;
  const seconds = parts.length === 3
    ? parts[0] * 3600 + parts[1] * 60 + parts[2]
    : parts[0] * 60 + parts[1];
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 86_400) return null;
  return Math.round(seconds * 1000);
}

function discFromPosition(position: string | null): number | null {
  if (!position) return null;
  const side = parseVinylSide(position);
  if (side) {
    // A/B -> disc 1, C/D -> disc 2, E/F -> disc 3, etc.
    const letterIndex = side.charCodeAt(0) - 65;
    if (letterIndex >= 0 && letterIndex < 26) return Math.floor(letterIndex / 2) + 1;
  }
  const discTrack = /^(\d+)[-.]\d+/.exec(position.trim());
  if (discTrack) {
    const disc = Number(discTrack[1]);
    if (Number.isInteger(disc) && disc >= 1 && disc <= 99) return disc;
  }
  return null;
}

export function parseDiscogsTracklist(rawTracklist: ReadonlyArray<DiscogsTrackItem> | undefined): DiscogsParsedTrack[] {
  if (!Array.isArray(rawTracklist)) return [];

  const flattened: Array<{ position: string | null; title: string; durationMs: number | null }> = [];
  for (const item of rawTracklist) {
    if (!item || typeof item !== "object") continue;
    const type = typeof item.type_ === "string" ? item.type_.toLowerCase() : "track";
    if (type === "heading") continue;
    if (type === "index") {
      if (Array.isArray(item.sub_tracks) && item.sub_tracks.length) {
        for (const sub of item.sub_tracks) {
          const title = providerText(sub?.title);
          if (!title) continue;
          const rawPos = providerText(sub?.position) ?? providerText(item.position) ?? null;
          flattened.push({
            position: rawPos ? rawPos.slice(0, 32) : null,
            title: title.slice(0, 500),
            durationMs: parseDiscogsDurationMs(sub?.duration),
          });
        }
      }
      continue;
    }
    const title = providerText(item.title);
    if (!title) continue;
    const rawPos = providerText(item.position) ?? null;
    flattened.push({
      position: rawPos ? rawPos.slice(0, 32) : null,
      title: title.slice(0, 500),
      durationMs: parseDiscogsDurationMs(item.duration),
    });
  }

  let currentDisc = 1;
  const trackCountsByDisc = new Map<number, number>();
  return flattened.map((entry) => {
    const inferredDisc = discFromPosition(entry.position);
    if (inferredDisc !== null) currentDisc = inferredDisc;
    const nextTrack = (trackCountsByDisc.get(currentDisc) ?? 0) + 1;
    trackCountsByDisc.set(currentDisc, nextTrack);
    return {
      position: entry.position,
      discNumber: currentDisc,
      trackNumber: nextTrack,
      title: entry.title,
      durationMs: entry.durationMs,
    };
  });
}

function inferReleaseType(formats: DiscogsReleaseResponse["formats"]): DiscogsReleaseDetail["releaseType"] {
  const descriptions = (formats ?? []).flatMap((f) => [
    ...(Array.isArray(f.descriptions) ? f.descriptions : []),
    ...(f.name ? [f.name] : []),
  ]).map((value) => value.toLowerCase());
  if (descriptions.some((d) => d === "compilation")) return "compilation";
  if (descriptions.some((d) => d === "ep" || d === "mini-album")) return "ep";
  if (descriptions.some((d) => d === "single" || d === "maxi-single")) return "single";
  return "album";
}

function summarizeFormats(formats: DiscogsReleaseResponse["formats"]): string | null {
  if (!Array.isArray(formats) || !formats.length) return null;
  const parts = formats.flatMap((fmt) => {
    const name = providerText(fmt.name);
    if (!name) return [];
    const qty = providerText(fmt.qty);
    const prefix = qty && qty !== "1" ? `${qty}×${name}` : name;
    const descs = Array.isArray(fmt.descriptions)
      ? fmt.descriptions.map((d) => providerText(d)).filter((d): d is string => Boolean(d)).slice(0, 3)
      : [];
    return [descs.length ? `${prefix}, ${descs.join(", ")}` : prefix];
  });
  return parts.length ? parts.join(" · ") : null;
}

function isSpacerCover(url: string | undefined): boolean {
  return !url || url.includes("spacer.gif");
}

function releaseTags(values: string[] | undefined, weight: number) {
  return (Array.isArray(values) ? values : []).flatMap((value) => {
    const name = providerText(value);
    return name && name.length <= 255 ? [{ name, weight }] : [];
  });
}

export async function searchRelease(artist: string, title: string) {
  const authorization = discogsAuthorization();
  if (!authorization) return null;

  const url = new URL("https://api.discogs.com/database/search");
  url.search = new URLSearchParams({ type: "release", artist, release_title: title, per_page: "10" }).toString();
  const response = await fetchProvider(url, { Authorization: authorization, "User-Agent": discogsUserAgent });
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
  const year = (item: Release) => parseYear(item.year) ?? undefined;
  matches.sort((left, right) => Number(right.exact) - Number(left.exact) ||
    (year(left.item) ?? Infinity) - (year(right.item) ?? Infinity));
  const { item } = matches[0];
  return {
    discogsId: String(item.id),
    releaseYear: year(item),
    recordLabel: Array.isArray(item.label) ? providerText(item.label[0]) : undefined,
    coverUrl: isSpacerCover(item.cover_image) ? undefined : httpsUrl(item.cover_image),
    tags: [...releaseTags(item.style, 1), ...releaseTags(item.genre, 0.85)],
  };
}

export type VinylSearchQuery = {
  query?: string;
  artist?: string;
  title?: string;
  catno?: string;
  barcode?: string;
  discogsId?: string;
  vinylOnly?: boolean;
  perPage?: number;
};

export async function searchVinylReleases(params: VinylSearchQuery): Promise<DiscogsSearchCandidate[]> {
  const authorization = discogsAuthorization();
  if (!authorization) throw new Error("Discogs credentials are not configured.");

  const directId = params.discogsId?.trim() || (params.query ? parseDiscogsReleaseId(params.query) : null);
  if (directId) {
    const release = await getDiscogsRelease(directId);
    if (!release) return [];
    const artist = release.artists.join(", ");
    return [{
      discogsId: release.discogsId,
      title: release.title,
      artist,
      fullTitle: artist ? `${artist} - ${release.title}` : release.title,
      year: release.releaseYear,
      country: release.country,
      label: release.recordLabel,
      catno: release.catno,
      format: release.formatSummary ? [release.formatSummary] : [],
      coverUrl: release.coverUrl,
      thumbUrl: release.coverUrl,
    }];
  }

  const searchParams = new URLSearchParams({
    type: "release",
    per_page: String(Math.min(20, Math.max(1, params.perPage ?? 12))),
  });
  if (params.vinylOnly !== false) searchParams.set("format", "Vinyl");
  if (params.query?.trim()) searchParams.set("q", params.query.trim());
  if (params.artist?.trim()) searchParams.set("artist", params.artist.trim());
  if (params.title?.trim()) searchParams.set("release_title", params.title.trim());
  if (params.catno?.trim()) searchParams.set("catno", params.catno.trim());
  if (params.barcode?.trim()) searchParams.set("barcode", params.barcode.trim());

  const url = new URL("https://api.discogs.com/database/search");
  url.search = searchParams.toString();
  const response = await fetchProvider(url, { Authorization: authorization, "User-Agent": discogsUserAgent });
  const { results } = await providerJson<{ results?: Release[] }>(response);
  if (!Array.isArray(results)) return [];

  const seen = new Set<string>();
  const candidates: DiscogsSearchCandidate[] = [];
  for (const item of results) {
    const fullTitle = providerText(item?.title);
    if (!fullTitle || !Number.isSafeInteger(item.id) || item.id! <= 0) continue;
    const discogsId = String(item.id);
    if (seen.has(discogsId)) continue;
    seen.add(discogsId);
    const { artist, title } = splitSearchTitle(fullTitle);
    const coverUrl = isSpacerCover(item.cover_image) ? null : (httpsUrl(item.cover_image) ?? null);
    const thumbUrl = isSpacerCover(item.thumb) ? coverUrl : (httpsUrl(item.thumb) ?? coverUrl);
    candidates.push({
      discogsId,
      title: title || fullTitle,
      artist,
      fullTitle,
      year: parseYear(item.year),
      country: providerText(item.country) ?? null,
      label: Array.isArray(item.label) ? (providerText(item.label[0]) ?? null) : null,
      catno: providerText(item.catno) && item.catno !== "none" ? providerText(item.catno)! : null,
      format: Array.isArray(item.format)
        ? item.format.map((f) => providerText(f)).filter((f): f is string => Boolean(f))
        : [],
      coverUrl,
      thumbUrl,
    });
  }
  return candidates;
}

export async function getDiscogsRelease(releaseId: string): Promise<DiscogsReleaseDetail | null> {
  const authorization = discogsAuthorization();
  if (!authorization) throw new Error("Discogs credentials are not configured.");
  if (!/^\d+$/.test(releaseId)) return null;

  const url = new URL(`https://api.discogs.com/releases/${releaseId}`);
  const response = await fetchProvider(url, { Authorization: authorization, "User-Agent": discogsUserAgent });
  if (response.status === 404) return null;
  const data = await providerJson<DiscogsReleaseResponse>(response);
  const title = providerText(data?.title);
  if (!title || !Number.isSafeInteger(data.id) || data.id! <= 0) return null;

  const artistNames = Array.isArray(data.artists)
    ? [...new Set(data.artists.flatMap((entry) => {
      const raw = providerText(entry?.anv) ?? providerText(entry?.name);
      if (!raw) return [];
      const cleaned = cleanDiscogsArtist(raw);
      return cleaned && cleaned.toLowerCase() !== "various" ? [cleaned] : cleaned ? [cleaned] : [];
    }))]
    : [];

  const primaryLabel = Array.isArray(data.labels) ? data.labels[0] : undefined;
  const recordLabel = primaryLabel ? (providerText(primaryLabel.name) ?? null) : null;
  const rawCatno = primaryLabel ? providerText(primaryLabel.catno) : undefined;
  const catno = rawCatno && rawCatno.toLowerCase() !== "none" ? rawCatno : null;

  const primaryImage = Array.isArray(data.images)
    ? data.images.find((img) => img.type === "primary" && !isSpacerCover(img.uri))
      ?? data.images.find((img) => !isSpacerCover(img.uri))
    : undefined;
  const coverUrl = httpsUrl(primaryImage?.uri) ?? (isSpacerCover(data.thumb) ? null : (httpsUrl(data.thumb) ?? null));

  const parsedYear = parseYear(data.year) ?? parseYear(data.released);
  const parsedDate = releaseDate(data.released) ?? (parsedYear ? String(parsedYear) : null);

  let originalReleaseYear: number | null = null;
  const masterId = Number.isSafeInteger(data.master_id) && data.master_id! > 0 ? String(data.master_id) : null;
  if (masterId) {
    try {
      const masterRes = await fetchProvider(
        new URL(`https://api.discogs.com/masters/${masterId}`),
        { Authorization: authorization, "User-Agent": discogsUserAgent },
      );
      if (masterRes.ok) {
        const masterData = await masterRes.json() as { year?: number };
        originalReleaseYear = parseYear(masterData?.year);
      }
    } catch {
      // Best-effort only; pressing year is already available.
    }
  }

  return {
    discogsId: String(data.id),
    masterId,
    title: title.slice(0, 500),
    artists: artistNames,
    releaseYear: parsedYear,
    originalReleaseYear: originalReleaseYear ?? parsedYear,
    releaseDate: parsedDate,
    releaseType: inferReleaseType(data.formats),
    country: providerText(data.country) ?? null,
    recordLabel: recordLabel ? recordLabel.slice(0, 255) : null,
    catno,
    formatSummary: summarizeFormats(data.formats),
    coverUrl,
    genres: [...releaseTags(data.styles, 1), ...releaseTags(data.genres, 0.85)],
    tracks: parseDiscogsTracklist(data.tracklist),
  };
}
