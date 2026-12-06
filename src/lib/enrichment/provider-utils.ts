export type WeightedTag = { name: string; weight: number };
export type DiscoveryRelease = {
  title: string;
  artistName: string;
  mbid?: string;
  coverUrl?: string;
  externalUrl?: string;
  similarityScore?: number;
};

export function providerText(value: unknown) {
  if (typeof value !== "string" || value.includes("\0")) return undefined;
  return value.trim() || undefined;
}

export function identity(value: string) {
  return value.normalize("NFKD").toLowerCase().replace(/\p{Mark}/gu, "")
    .replace(/[^\p{Letter}\p{Number}]+/gu, " ").trim();
}

export function matchesName(value: unknown, expected: string) {
  const name = providerText(value);
  return !!name && (name.toLowerCase() === expected.trim().toLowerCase() ||
    (!!identity(name) && identity(name) === identity(expected)));
}

export function httpsUrl(value: unknown) {
  const text = providerText(value);
  if (!text || text.length > 2048) return undefined;
  try {
    const url = new URL(text);
    if (url.protocol === "https:" && !url.username && !url.password) return url.href;
  } catch {
    return undefined;
  }
}

export function musicBrainzId(value: unknown) {
  return typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)
    ? value.toLowerCase() : undefined;
}

export function releaseDate(value: unknown) {
  if (typeof value !== "string" || !/^\d{4}(?:-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12]\d|3[01]))?)?$/.test(value)) {
    return undefined;
  }
  if (value.length === 10) {
    const parsed = new Date(value);
    if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) return undefined;
  }
  return value;
}

export function weightedTags(values: unknown[]): WeightedTag[] {
  const tags = values.flatMap((value) => {
    if (!value || typeof value !== "object" || !("name" in value)) return [];
    const name = providerText(value.name);
    if (!name || name.length > 255) return [];
    const count = "count" in value && (typeof value.count === "string" || typeof value.count === "number")
      ? Number(value.count) : undefined;
    return [{ name, count: count !== undefined && Number.isFinite(count) ? Math.max(0, count) : undefined }];
  });
  const max = tags.reduce((highest, { count }) => Math.max(highest, count ?? 0), 0);
  return tags.map(({ name, count }, index) => ({ name, weight: max && count !== undefined ? count / max : 1 / (index + 1) }));
}

export async function fetchProvider(url: URL, headers?: HeadersInit) {
  return fetch(url, { headers, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(8_000) });
}

export async function providerJson<T>(response: Response): Promise<T> {
  if (!response.ok) throw new Error(`Provider request returned HTTP ${response.status}.`);
  return response.json();
}
