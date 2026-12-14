import type { AlbumDetail, AlbumTrack } from "@/lib/admin-cms";
import type { AlbumInput } from "@/lib/cms-input";
import { albumProviderFields, isProviderFieldLocked } from "@/lib/field-locks";

export const emptyAlbum: AlbumDetail = {
  id: "", title: "", slug: "", sortTitle: null, releaseType: "album", status: "listen_to",
  releaseDate: null, releaseYear: null, explicit: false, totalTracks: null, lengthMs: null, avgTrackMs: null,
  coverUrl: null, coverPath: null, spotifyId: null, spotifyUrl: null, lastfmUrl: null,
  lastfmListeners: null, lastfmPlaycount: null, deezerFans: null, recordLabel: null, originalReleaseYear: null,
  audioFeatures: null, mbid: null,
  discogsId: null, appleMusicId: null, wpPostId: null, rating: null, favorite: false, notes: null, reviewBody: null,
  unreleased: false, hidden: false, lockedFields: {}, providerMeta: {}, listenCount: 0,
  firstListenedAt: null, lastListenedAt: null, emptyDiscoveryFetchedAt: null, createdAt: "", updatedAt: "",
  hasMetadataVec: false, hasEffnetVec: false, hasClapVec: false, hasMertVec: false,
  metadataVecPreview: null, effnetVecPreview: null, clapVecPreview: null, mertVecPreview: null,
  audioSourceUrl: null, artists: [], genres: [], tracks: [], jobs: [],
};

export const providerLabels = {
  title: "Title", releaseType: "Release type", releaseDate: "Release date", releaseYear: "Release year",
  explicit: "Explicit release", totalTracks: "Track count", lengthMs: "Length", coverUrl: "Cover art",
  coverPath: "Cover art", artists: "Artists", genres: "Genres", tracks: "Tracklist",
  spotifyUrl: "Spotify URL", lastfmUrl: "Last.fm URL", lastfmPlaycount: "Last.fm listeners", mbid: "MusicBrainz ID",
  discogsId: "Discogs ID", appleMusicId: "Apple Music ID",
} satisfies Record<typeof albumProviderFields[number], string>;

export type AlbumProviderField = keyof typeof providerLabels;
export type DraftLink = { id?: string; name: string; key: string };
export type DraftTrack = Omit<AlbumTrack, "id"> & { id?: string; key: string };
export type AlbumDraft = Omit<AlbumDetail, "artists" | "genres" | "tracks"> & {
  artists: DraftLink[];
  genres: DraftLink[];
  tracks: DraftTrack[];
};

export function toAlbumDraft(album: AlbumDetail): AlbumDraft {
  return {
    ...album,
    artists: album.artists.map(({ id, name }) => ({ id, name, key: id })),
    genres: album.genres.map(({ id, name }) => ({ id, name, key: id })),
    tracks: album.tracks.map((track) => ({ ...track, key: track.id })),
  };
}

const scalarFields = [
  "title", "slug", "sortTitle", "releaseType", "releaseDate", "releaseYear", "explicit", "totalTracks", "lengthMs",
  "coverUrl", "coverPath", "spotifyId", "spotifyUrl", "lastfmUrl", "mbid", "discogsId", "appleMusicId", "rating",
  "favorite", "notes", "reviewBody", "unreleased", "hidden", "status",
] as const;

function linkPayload(links: DraftLink[]) {
  return links.filter(({ id, name }) => id || name.trim()).map(({ id, name }) => id ? { id } : { name: name.trim() });
}

function trackMetadata(track: DraftTrack) {
  const { id, title, position, discNumber, trackNumber, durationMs, explicit, spotifyId, previewUrl } = track;
  return { id, title, position, discNumber, trackNumber, durationMs, explicit, spotifyId, previewUrl };
}

export function albumPatch(saved: AlbumDetail, draft: AlbumDraft, unlockAll: boolean): AlbumInput {
  const original = toAlbumDraft(saved);
  const patch: AlbumInput = Object.fromEntries(
    scalarFields.filter((field) => draft[field] !== original[field]).map((field) => [field, draft[field]]),
  );

  if (typeof draft.lastfmPlaycount !== "string" && draft.lastfmPlaycount !== original.lastfmPlaycount) {
    patch.lastfmPlaycount = draft.lastfmPlaycount;
  }

  for (const field of ["artists", "genres"] as const) {
    const links = linkPayload(draft[field]);
    if (JSON.stringify(links) !== JSON.stringify(linkPayload(original[field]))) patch[field] = links;
  }
  if (JSON.stringify(draft.tracks.map(trackMetadata)) !== JSON.stringify(original.tracks.map(trackMetadata))) {
    patch.tracks = draft.tracks.map((track) => ({
      ...trackMetadata(track), ...(!track.id && { highlight: track.highlight }),
    }));
  }

  const previousHighlights = new Map(saved.tracks.map((track) => [track.id, track.highlight]));
  const changedHighlights = draft.tracks.flatMap(({ id, highlight }) => (
    id && highlight !== previousHighlights.get(id) ? [[id, highlight] as const] : []
  ));
  if (changedHighlights.length) patch.trackHighlights = Object.fromEntries(changedHighlights);

  const switches = albumProviderFields.flatMap((field) => {
    const locked = isProviderFieldLocked(draft.lockedFields, field);
    return Object.hasOwn(patch, field) || locked !== isProviderFieldLocked(saved.lockedFields, field) ||
      (unlockAll && locked) ? [[field, locked] as const] : [];
  });
  if (switches.length) patch.lockedFields = Object.fromEntries(switches);
  if (unlockAll) patch.unlockAll = true;
  return patch;
}
