// Client-safe catalog filter model shared by the public catalog UI and its server page.

export const catalogPageSize = 24;

export const catalogSorts = [
  { value: "recent", label: "Recently played" },
  { value: "rating", label: "Highest rated" },
  { value: "release_date", label: "Release date" },
  { value: "title", label: "Title A–Z" },
  { value: "oldest", label: "Least recently played" },
] as const;
export type CatalogSort = (typeof catalogSorts)[number]["value"];

export const releaseTypeLabels: Record<string, string> = {
  album: "LP", ep: "EP", single: "Single", compilation: "Compilation", live: "Live", other: "Other",
};

export type CatalogFilters = {
  q: string;
  sort: CatalogSort;
  artist: string[];
  genre: string[];
  releaseType: string | null;
  ratingMin: number | null;
  ratingMax: number | null;
  favorite: boolean;
  includeListenTo: boolean;
  explicit: boolean;
  unreleased: boolean;
  releaseFrom: string;
  releaseTo: string;
  listenedFrom: string;
  listenedTo: string;
};

/** Everything the filter drawer controls; search and sort live in the toolbar. */
export const drawerDefaults: Omit<CatalogFilters, "q" | "sort"> = {
  artist: [], genre: [], releaseType: null, ratingMin: null, ratingMax: null,
  favorite: false, includeListenTo: false, explicit: false, unreleased: false,
  releaseFrom: "", releaseTo: "", listenedFrom: "", listenedTo: "",
};

export const emptyFilters: CatalogFilters = { q: "", sort: "recent", ...drawerDefaults };

const sortValues = new Set<string>(catalogSorts.map(({ value }) => value));
const datePattern = /^\d{4}-\d{2}-\d{2}$/;

function list(params: URLSearchParams, name: string) {
  return [...new Set(params.getAll(name).flatMap((value) => value.split(",")).map((v) => v.trim()).filter(Boolean))];
}

function rating(value: string | null) {
  if (value === null || !/^\d+$/.test(value)) return null;
  const number = Number(value);
  return number >= 0 && number <= 100 ? number : null;
}

function date(value: string | null) {
  if (!value || !datePattern.test(value) || value.startsWith("0000-")) return "";
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().startsWith(value) ? value : "";
}

export function filtersFromParams(params: URLSearchParams): CatalogFilters {
  const sort = params.get("sort") ?? "";
  return {
    q: (params.get("q") ?? "").slice(0, 200),
    sort: sortValues.has(sort) ? (sort as CatalogSort) : "recent",
    artist: list(params, "artist"),
    genre: list(params, "genre"),
    releaseType: params.get("releaseType") && Object.hasOwn(releaseTypeLabels, params.get("releaseType")!)
      ? params.get("releaseType") : null,
    ratingMin: rating(params.get("ratingMin")),
    ratingMax: rating(params.get("ratingMax")),
    favorite: params.get("favorite") === "true",
    includeListenTo: params.get("includeListenTo") === "true",
    explicit: params.get("explicit") === "true",
    unreleased: params.get("unreleased") === "true",
    releaseFrom: date(params.get("releaseFrom")),
    releaseTo: date(params.get("releaseTo")),
    listenedFrom: date(params.get("listenedFrom")),
    listenedTo: date(params.get("listenedTo")),
  };
}

/** Serializes only non-default values, so the URL and API query stay short. */
export function filtersToParams(filters: CatalogFilters) {
  const params = new URLSearchParams();
  const q = filters.q.trim();
  if (q) params.set("q", q);
  if (filters.sort !== "recent") params.set("sort", filters.sort);
  for (const slug of filters.artist) params.append("artist", slug);
  for (const slug of filters.genre) params.append("genre", slug);
  if (filters.releaseType) params.set("releaseType", filters.releaseType);
  if (filters.ratingMin !== null) params.set("ratingMin", String(filters.ratingMin));
  if (filters.ratingMax !== null) params.set("ratingMax", String(filters.ratingMax));
  if (filters.favorite) params.set("favorite", "true");
  if (filters.includeListenTo) params.set("includeListenTo", "true");
  if (filters.explicit) params.set("explicit", "true");
  if (filters.unreleased) params.set("unreleased", "true");
  for (const key of ["releaseFrom", "releaseTo", "listenedFrom", "listenedTo"] as const) {
    if (filters[key]) params.set(key, filters[key]);
  }
  return params;
}

/** Number of drawer filters in use (search and sort are not counted). */
export function activeFilterCount(filters: CatalogFilters) {
  return filters.artist.length + filters.genre.length + Number(Boolean(filters.releaseType)) +
    Number(filters.ratingMin !== null || filters.ratingMax !== null) + Number(filters.favorite) +
    Number(filters.includeListenTo) + Number(filters.explicit) +
    Number(filters.unreleased) + Number(Boolean(filters.releaseFrom || filters.releaseTo)) +
    Number(Boolean(filters.listenedFrom || filters.listenedTo));
}

export function isSearching(filters: CatalogFilters) {
  return [...filters.q.trim()].length >= 2;
}

export function formatRating(value: number | null | undefined) {
  return value === null || value === undefined ? null : String(value);
}

export function formatDuration(ms: number | null | undefined) {
  if (!ms) return "";
  const total = Math.round(ms / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, "0");
  return hours ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}` : `${minutes}:${seconds}`;
}

const dayFormat = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const monthFormat = new Intl.DateTimeFormat("en-US", { month: "short", year: "numeric", timeZone: "UTC" });

/** "Jun 15, 2024" for ISO dates or timestamps; partial release dates ("2024-06", "2024") keep their precision. */
export function formatDate(value: string | null | undefined) {
  if (!value) return "";
  if (/^\d{4}$/.test(value)) return value;
  const partialMonth = /^\d{4}-\d{2}$/.test(value);
  const dateOnly = datePattern.test(value);
  const day = partialMonth ? `${value}-01` : value;
  if ((partialMonth || dateOnly) && !date(day)) return "";
  // Stored timestamps carry an offset. Leave other legacy strings as plain text.
  if (!partialMonth && !dateOnly && !/(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return value;
  const parsed = new Date(partialMonth || dateOnly ? `${day}T00:00:00Z` : value);
  return Number.isNaN(parsed.getTime()) ? "" : (partialMonth ? monthFormat : dayFormat).format(parsed);
}
