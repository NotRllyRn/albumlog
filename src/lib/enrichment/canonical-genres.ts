import { eq } from "drizzle-orm";

import { appSettings } from "@/db/schema";

import snapshot from "./canonical-genres.json";
import type { Database } from "./catalog";
import { fetchMusicBrainz } from "./musicbrainz";
import { providerText } from "./provider-utils";

const settingsKey = "canonical_genres";
const refreshInterval = 24 * 60 * 60_000;

export function normalizeGenreKey(raw: string) {
  const key = raw.normalize("NFKC").toLowerCase().normalize("NFKD")
    .replace(/[^\p{Letter}\p{Mark}\p{Number}]+/gu, " ").trim().normalize("NFC");
  if (key === "rnb" || key === "r n b" || key === "r and b") return "r b";
  if (key === "drum bass" || key === "drum n bass") return "drum and bass";
  return key;
}

export function canonicalizeGenre(raw: string, allowlist: Map<string, string>): string | null {
  return allowlist.get(normalizeGenreKey(raw)) ?? null;
}

export const bundledGenreAllowlist = new Map(snapshot.map((name) => [normalizeGenreKey(name), name]));

async function readSettings(db: Database) {
  const [row] = await db.select({ value: appSettings.value, updatedAt: appSettings.updatedAt }).from(appSettings)
    .where(eq(appSettings.key, settingsKey));
  const value = row?.value;
  if (!value || typeof value !== "object" || !("genres" in value)) return null;
  const names = value.genres;
  if (!Array.isArray(names) || !names.length || !names.every((name): name is string => typeof name === "string")) return null;
  return { names, updatedAt: row.updatedAt };
}

export async function getCanonicalGenreAllowlist(db: Database) {
  const stored = await readSettings(db);
  return stored ? new Map(stored.names.map((name) => [normalizeGenreKey(name), name])) : bundledGenreAllowlist;
}

export async function refreshCanonicalGenres(db: Database) {
  const stored = await readSettings(db);
  if (stored && Date.now() - stored.updatedAt.getTime() < refreshInterval) return;

  const url = new URL("https://musicbrainz.org/ws/2/genre/all?fmt=txt");
  const response = await fetchMusicBrainz(url, "text/plain");
  if (!response.ok || !response.headers.get("content-type")?.startsWith("text/plain")) {
    throw new Error(`MusicBrainz genre refresh returned an unexpected response (HTTP ${response.status}).`);
  }
  const names = new Set((await response.text()).split(/\r?\n/).map(providerText).filter((name): name is string =>
    !!name && name.length <= 255 && !!normalizeGenreKey(name)));
  if (names.size < snapshot.length / 2) throw new Error("MusicBrainz returned an incomplete genre list.");

  const updatedAt = new Date();
  const value = { updatedAt: updatedAt.toISOString(), genres: [...names] };
  await db.insert(appSettings).values({ key: settingsKey, value, updatedAt }).onConflictDoUpdate({
    target: appSettings.key, set: { value, updatedAt },
  });
}
