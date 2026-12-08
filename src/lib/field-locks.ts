import { isLocalPreviewUrl } from "@/lib/preview-url";

export const albumProviderFields = [
  "title", "releaseType", "releaseDate", "releaseYear", "explicit", "totalTracks", "lengthMs",
  "coverUrl", "coverPath", "artists", "genres", "tracks", "spotifyUrl", "lastfmUrl", "lastfmPlaycount", "mbid", "discogsId", "appleMusicId",
] as const;

export const artistProviderFields = ["name", "image", "mbid", "lastfmUrl"] as const;
const artistUpdateFields = ["name", "imageUrl", "imagePath", "mbid", "lastfmUrl"] as const;
const coverFields = ["coverUrl", "coverPath"] as const;

export const editorOwnedFields = [
  "rating", "favorite", "notes", "reviewBody", "unreleased", "hidden", "highlight",
] as const;

type ProviderField = typeof albumProviderFields[number] | typeof artistProviderFields[number];
type UpdateField = typeof albumProviderFields[number] | typeof artistUpdateFields[number];
type FieldLocks = Record<string, boolean>;
const providerFields = [...new Set<ProviderField>([...albumProviderFields, ...artistProviderFields])];
const updateFields = [...new Set<UpdateField>([...albumProviderFields, ...artistUpdateFields])];

export function isProviderFieldLocked(locks: FieldLocks, field: ProviderField | UpdateField) {
  if (field === "coverUrl" || field === "coverPath") {
    return locks.cover === true || coverFields.some((key) => locks[key] === true);
  }
  if (field === "imageUrl" || field === "imagePath") return locks.image === true;
  return locks[field] === true;
}

export function mergeManualLocks(
  existingLocks: FieldLocks,
  editedProviderFields: readonly string[],
  explicitLockToggles: FieldLocks = {},
): FieldLocks {
  const unlockAll = explicitLockToggles.unlockAll === true;
  const locks = unlockAll ? {} : { ...existingLocks };
  const coverToggles = coverFields.map((field) => explicitLockToggles[field]);
  const coverEdited = coverFields.some((field) => editedProviderFields.includes(field));
  const coverLocked = isProviderFieldLocked(existingLocks, "coverUrl");
  const lockCover = coverToggles.includes(true) ||
    (!coverToggles.includes(false) && !unlockAll && (coverEdited || coverLocked));
  delete locks.cover;

  for (const field of providerFields) {
    if (field === "coverUrl" || field === "coverPath") {
      if (lockCover) locks[field] = true;
      else delete locks[field];
      continue;
    }
    if (!unlockAll && editedProviderFields.includes(field)) locks[field] = true;
    if (Object.hasOwn(explicitLockToggles, field)) {
      if (explicitLockToggles[field]) locks[field] = true;
      else delete locks[field];
    }
  }
  return locks;
}

type ProviderTrack = {
  id?: string;
  title?: string;
  spotifyId?: string | null;
  discNumber?: number;
  trackNumber?: number;
  highlight?: boolean;
  previewUrl?: string | null;
};

function isTrackList(value: unknown): value is ProviderTrack[] {
  return Array.isArray(value) && value.every((track) => track && typeof track === "object" && !Array.isArray(track));
}

function mergeTracks(existing: ProviderTrack[], incoming: ProviderTrack[]) {
  const remaining = new Set(existing.keys());
  const matches = new Map<number, ProviderTrack>();

  // Match stable identities first across the entire batch, then match unambiguous title/slot pairs.
  const compatibleLocalId = (old: ProviderTrack, next: ProviderTrack) =>
    !old.id || !next.id || old.id === next.id;
  const sameTitle = (old: ProviderTrack, next: ProviderTrack) =>
    Boolean(
      old.title &&
      old.title === next.title &&
      compatibleLocalId(old, next) &&
      (!old.spotifyId || !next.spotifyId),
    );
  const matchers: ((old: ProviderTrack, next: ProviderTrack) => boolean)[] = [
    (old, next) => Boolean(old.id && old.id === next.id),
    (old, next) => Boolean(old.spotifyId && old.spotifyId === next.spotifyId && compatibleLocalId(old, next)),
    (old, next) => sameTitle(old, next) && old.discNumber === next.discNumber &&
      old.trackNumber === next.trackNumber,
    sameTitle,
  ];

  for (const match of matchers) {
    const pending = incoming.map((track, index) => ({ track, index })).filter(({ index }) => !matches.has(index));
    const available = [...remaining];
    pending.forEach(({ track, index }) => {
      const candidates = available.filter((oldIndex) => match(existing[oldIndex], track));
      if (candidates.length !== 1) return;
      const [oldIndex] = candidates;
      const old = existing[oldIndex];
      if (pending.some((other) => other.index !== index && match(old, other.track))) return;
      matches.set(index, old);
      remaining.delete(oldIndex);
    });
  }

  // Leave the existing tracklist in place if this payload would discard a starred track.
  if ([...remaining].some((index) => existing[index].highlight === true)) return existing;

  return incoming.map((track, index) => {
    const old = matches.get(index);
    return {
      ...track, ...(old?.id && { id: old.id }), highlight: old?.highlight ?? false,
      ...(isLocalPreviewUrl(old?.previewUrl) && { previewUrl: old.previewUrl }),
    };
  });
}

export function applyProviderUpdate<Existing extends object>(
  existing: Existing,
  incoming: object,
  lockedFields: FieldLocks,
) {
  const updated = { ...existing };
  const values = updated as Record<string, unknown>;
  const incomingValues = incoming as Record<string, unknown>;
  const appliedFields: UpdateField[] = [];
  const skippedLockedFields: UpdateField[] = [];
  const fields = Object.hasOwn(existing, "title") ? albumProviderFields
    : Object.hasOwn(existing, "name") ? artistUpdateFields : updateFields;

  for (const field of fields) {
    if (!Object.hasOwn(incoming, field) || incomingValues[field] === undefined) continue;
    if (isProviderFieldLocked(lockedFields, field)) {
      skippedLockedFields.push(field);
      continue;
    }

    const value = incomingValues[field];
    if (field === "tracks") {
      if (!isTrackList(value)) continue;
      const current = isTrackList(values.tracks) ? values.tracks : [];
      const next = mergeTracks(current, value);
      if (next === current) continue;
      values.tracks = next;
    } else {
      values[field] = value;
    }
    appliedFields.push(field);
  }

  return { updated, appliedFields, skippedLockedFields };
}
