import { eq, sql, type SQLWrapper } from "drizzle-orm";

import type { Database, Transaction } from "@/lib/enrichment/catalog";
import { albumArtists, albumGenres, albums, artists, genres, jobs } from "@/db/schema";

export const metadataDimensions = 384;

export type AlbumMetadataInput = {
  genres?: readonly { name: string; weight?: number }[];
  artists?: readonly { id?: string; name?: string }[];
  releaseYear?: number | null;
  originalReleaseYear?: number | null;
  releaseDate?: string | null;
  releaseType?: string | null;
  recordLabel?: string | null;
  reviewBody?: string | null;
  notes?: string | null;
};

const genericLabels = new Set([
  "not on label", "self released", "independent", "none", "unknown",
  "distrokid", "tunecore", "cd baby", "cdbaby", "amuse", "awal", "unitedmasters", "ditto music",
  "universal", "universal music", "universal music group", "umg", "umg recordings",
  "sony", "sony music", "sony music entertainment", "columbia", "columbia records", "rca", "rca records", "epic", "epic records", "arista",
  "warner", "warner music", "warner music group", "warner records", "warner bros", "warner bros records", "atlantic", "atlantic records", "elektra", "rhino",
  "emi", "capitol", "capitol records", "virgin", "virgin records", "parlophone", "interscope", "interscope records",
  "republic", "republic records", "island", "island records", "def jam", "def jam recordings", "polydor", "geffen", "geffen records", "mca",
]);

function normalizeLabel(value: string | null | undefined) {
  if (!value) return "";
  // Strip trailing corporate/licensing suffixes like ", LLC", "Inc.", "under exclusive license to ..."
  const cleaned = value
    .replace(/[,;\s]+under\s+exclusive\s+licen[cs]e\s+to\b.*$/i, "")
    .replace(/\s*,?\s*\b(?:llc|inc|ltd|corp|gmbh|s\.?a\.?|pty|b\.?v\.?)\b[.,\s]*$/i, "")
    .trim();
  const norm = normalize(cleaned);
  if (!norm || norm.length < 2 || genericLabels.has(norm)) return "";
  return norm;
}

const stopwords = new Set(
  "a about after all also am an and any are as at be been being but by can could did do does for from had has have he her him his how i if in into is it its me more my no not of on one or our out over she so some than that the their them there these they this to too us up very was we were what when where which who will with would you your".split(" "),
);

function normalize(value: string) {
  return value.normalize("NFKD").toLowerCase().replace(/\p{M}/gu, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function hashFeature(feature: string) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < feature.length; index++) {
    hash = Math.imul(hash ^ feature.charCodeAt(index), 0x01000193);
  }
  return (hash ^ (hash >>> 16)) >>> 0;
}

export function computeMetadataVector(input: AlbumMetadataInput): number[] {
  const features = new Map<string, number>();
  function addFeature(kind: string, value: string, weight: number) {
    if (!value || !Number.isFinite(weight) || weight <= 0) return;
    const key = `${kind}:${value}`;
    features.set(key, Math.max(features.get(key) ?? 0, weight));
  }

  for (const genre of input.genres ?? []) {
    addFeature("genre", normalize(genre.name), 3 * (genre.weight ?? 1));
  }
  for (const artist of input.artists ?? []) {
    addFeature("artist-id", artist.id ?? "", 2);
    addFeature("artist-name", normalize(artist.name ?? ""), 2);
  }

  const year = input.originalReleaseYear ?? input.releaseYear ?? Number(input.releaseDate?.match(/^\d{4}(?=-|$)/)?.[0]);
  if (Number.isInteger(year) && year > 0) {
    const decade = Math.floor(year / 10) * 10;
    addFeature("decade", String(decade), 1.2);
    addFeature("decade", String(decade - 10), 0.4);
    addFeature("decade", String(decade + 10), 0.4);
  }
  const label = normalizeLabel(input.recordLabel);
  if (label) addFeature("label", label, 1.0);
  addFeature("release-type", normalize(input.releaseType ?? ""), 0.6);

  const textFeatures = new Set<string>();
  for (const text of [input.reviewBody, input.notes]) {
    const tokens = normalize(text ?? "").split(" ").filter((token) => token && !stopwords.has(token));
    tokens.forEach((token, index) => {
      textFeatures.add(token);
      if (index > 0) textFeatures.add(`${tokens[index - 1]} ${token}`);
    });
  }
  // Keep text weighted as a group so long reviews do not drown out genres.
  const textWeight = 1 / Math.sqrt(textFeatures.size || 1);
  for (const feature of textFeatures) addFeature("text", feature, textWeight);

  const vector = new Array<number>(metadataDimensions).fill(0);
  for (const feature of [...features.keys()].sort()) {
    const hash = hashFeature(feature);
    const sign = hash >= 0x80000000 ? -1 : 1;
    vector[hash % metadataDimensions] += sign * features.get(feature)!;
  }
  const norm = Math.hypot(...vector);
  if (!Number.isFinite(norm)) return vector.fill(0);
  return norm ? vector.map((value) => value / norm) : vector;
}

export async function updateAlbumMetadataVector(db: Database | Transaction, albumId: string): Promise<number[] | null> {
  if ("$client" in db) return db.transaction((tx) => updateAlbumMetadataVector(tx, albumId));

  const [album] = await db.select({
    releaseType: albums.releaseType,
    releaseDate: albums.releaseDate,
    releaseYear: albums.releaseYear,
    originalReleaseYear: albums.originalReleaseYear,
    recordLabel: albums.recordLabel,
    reviewBody: albums.reviewBody,
    notes: albums.notes,
  }).from(albums).where(eq(albums.id, albumId)).for("update");
  if (!album) return null;

  const linkedArtists = await db.select({ id: artists.id, name: artists.name })
    .from(albumArtists).innerJoin(artists, eq(albumArtists.artistId, artists.id))
    .where(eq(albumArtists.albumId, albumId));
  const linkedGenres = await db.select({ name: genres.name, weight: albumGenres.weight })
    .from(albumGenres).innerJoin(genres, eq(albumGenres.genreId, genres.id))
    .where(eq(albumGenres.albumId, albumId));
  const metadataVec = computeMetadataVector({ ...album, artists: linkedArtists, genres: linkedGenres });

  await db.update(albums).set({ metadataVec }).where(eq(albums.id, albumId));
  return metadataVec;
}

export async function queueMetadataVectorJobs(tx: Transaction, albumIds: SQLWrapper) {
  await tx.execute(sql`
    insert into ${jobs} (type, payload)
    select 'recompute_metadata_vec', jsonb_build_object('albumId', album_id)
    from (${albumIds}) as source (album_id)
  `);
}
