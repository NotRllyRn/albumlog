import { z } from "zod";

import { albumStatus, releaseType } from "@/db/schema";
import { isRecordId } from "@/lib/admin-dashboard";
import { albumProviderFields, artistProviderFields } from "@/lib/field-locks";
import { isMediaPath } from "@/lib/media-path";
import { isLocalPreviewUrl } from "@/lib/preview-url";

const text = z.string().refine((value) => !value.includes("\u0000"), "NUL characters are not allowed.");
const title = text.trim().min(1).max(500);
const name = text.trim().min(1).max(255);
const externalId = text.trim().min(1).max(255).nullable();
const recordId = text.refine(isRecordId, "Invalid UUID.").transform((value) => value.toLowerCase());
const slug = text.trim().max(255).regex(/^[\p{Letter}\p{Number}]+(?:-[\p{Letter}\p{Number}]+)*$/u);
const nonnegative = z.number().int().min(0).max(2147483647);
const maxTrackCount = 10_000;
const position = nonnegative.min(1).max(maxTrackCount);
const url = text.max(2048).pipe(z.url({ protocol: /^https?$/ })).nullable();
const path = text.refine(isMediaPath, "Invalid media path.").nullable();
const releaseDate = z.union([
  text.regex(/^\d{4}(?:-(?:0[1-9]|1[0-2]))?$/),
  z.iso.date(),
]).nullable();

const artistLink = z.union([
  z.strictObject({ id: recordId, role: name.optional() }),
  z.strictObject({ name, role: name.optional() }),
  name.transform((value) => ({ name: value })),
]);

const genreLink = z.union([
  z.strictObject({ id: recordId, weight: z.number().min(0).max(1).optional() }),
  z.strictObject({ name, weight: z.number().min(0).max(1).optional() }),
  name.transform((value) => ({ name: value })),
]);

const track = z.strictObject({
  id: recordId.optional(),
  title,
  position: text.trim().min(1).max(32).nullable().optional(),
  discNumber: position.default(1),
  trackNumber: position,
  durationMs: nonnegative.nullable().optional(),
  explicit: z.boolean().optional(),
  spotifyId: externalId.optional(),
  previewUrl: z.union([url, text.refine(isLocalPreviewUrl)]).optional(),
  highlight: z.boolean().optional(),
});

const trackList = z.array(track).max(500).superRefine((items, ctx) => {
  const slots = new Set<string>();
  const ids = new Set<string>();
  for (const [index, item] of items.entries()) {
    const slot = `${item.discNumber}:${item.trackNumber}`;
    if (slots.has(slot)) {
      ctx.addIssue({ code: "custom", path: [index, "trackNumber"], message: "Duplicate disc and track number." });
    }
    slots.add(slot);
    if (!item.id) continue;
    if (ids.has(item.id)) ctx.addIssue({ code: "custom", path: [index, "id"], message: "Duplicate track ID." });
    ids.add(item.id);
  }
});

const albumInput = z.strictObject({
  title,
  slug,
  sortTitle: title.nullable(),
  releaseType: z.enum(releaseType.enumValues),
  releaseDate,
  releaseYear: z.number().int().min(0).max(9999).nullable(),
  explicit: z.boolean(),
  totalTracks: nonnegative.max(maxTrackCount).nullable(),
  lengthMs: nonnegative.nullable(),
  coverUrl: url,
  coverPath: path,
  artists: z.array(artistLink).max(50),
  genres: z.array(genreLink).max(100),
  tracks: trackList,
  spotifyId: externalId,
  spotifyUrl: url,
  lastfmUrl: url,
  lastfmPlaycount: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable(),
  mbid: externalId,
  discogsId: externalId,
  appleMusicId: externalId,
  rating: z.number().int().min(0).max(100).nullable(),
  favorite: z.boolean(),
  notes: text.max(50_000).nullable(),
  reviewBody: text.max(100_000).nullable(),
  unreleased: z.boolean(),
  hidden: z.boolean(),
  status: z.enum(albumStatus.enumValues),
  trackHighlights: z.record(recordId, z.boolean()),
  lockedFields: z.partialRecord(z.enum(albumProviderFields), z.boolean()),
  unlockAll: z.boolean(),
});

export const newAlbumInput = albumInput.partial().required({ title: true });
export const patchAlbumInput = albumInput.partial();

const artistInput = z.strictObject({
  name,
  slug,
  imageUrl: url,
  imagePath: path,
  spotifyId: externalId,
  mbid: externalId,
  lastfmUrl: url,
  lockedFields: z.partialRecord(z.enum(artistProviderFields), z.boolean()),
  unlockAll: z.boolean(),
});

export const newArtistInput = artistInput.partial().required({ name: true });
export const patchArtistInput = artistInput.partial();

const genreInput = z.strictObject({
  name,
  slug,
  colorToken: text.trim().max(100).regex(/^[\w#-]+$/).nullable(),
});

export const newGenreInput = genreInput.partial().required({ name: true });
export const patchGenreInput = genreInput.partial();

const page = z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(1).max(10000));
const pageSize = z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(1).max(100));
export const albumQuery = z.object({
  search: text.trim().max(200).default(""),
  status: z.enum(albumStatus.enumValues).optional(),
  page: page.optional().transform((value) => value ?? 1),
  limit: pageSize.optional().transform((value) => value ?? 25),
});

export type AlbumInput = z.infer<typeof patchAlbumInput>;
export type ArtistInput = z.infer<typeof patchArtistInput>;
export type GenreInput = z.infer<typeof patchGenreInput>;
