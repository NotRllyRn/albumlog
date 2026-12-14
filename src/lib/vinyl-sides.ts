export type VinylSideTrack = {
  position?: string | null;
  discNumber: number;
  trackNumber: number;
};

/**
 * Extracts a vinyl side label ("A", "B", "C", "AA", etc.) from a Discogs track position
 * like "A1", "B2", "A", "A-3", "Side A1", or "AA1". Returns null for numeric-only positions.
 */
export function parseVinylSide(position: string | null | undefined): string | null {
  if (!position) return null;
  const cleaned = position.trim().replace(/^side\s+/i, "");
  const match = /^([A-Z]{1,2})(?:[\s.\-_]*\d+[a-z]?|[a-z])?$/i.exec(cleaned);
  if (!match) return null;
  const side = match[1].toUpperCase();
  // Avoid treating Roman numerals like "IV" or "CD" as vinyl sides unless single letter or doubled (AA/BB).
  if (side.length === 2 && side[0] !== side[1]) return null;
  return side;
}

export function hasVinylSides(tracks: ReadonlyArray<{ position?: string | null }>): boolean {
  return tracks.some((track) => parseVinylSide(track.position) !== null);
}

export type TrackGroup<T extends VinylSideTrack> = {
  key: string;
  label: string | null;
  isVinylSide: boolean;
  tracks: T[];
};

/**
 * Groups tracks by vinyl side ("Side A", "Side B", ...) when vinyl positions are present,
 * otherwise falls back to multi-disc grouping ("Disc 1", "Disc 2", ...).
 */
export function groupTracksForDisplay<T extends VinylSideTrack>(tracks: ReadonlyArray<T>): TrackGroup<T>[] {
  if (!tracks.length) return [];

  if (hasVinylSides(tracks)) {
    const groups: TrackGroup<T>[] = [];
    const byKey = new Map<string, TrackGroup<T>>();
    for (const track of tracks) {
      const side = parseVinylSide(track.position);
      const key = side ? `side:${side}` : `disc:${track.discNumber}`;
      let group = byKey.get(key);
      if (!group) {
        group = {
          key,
          label: side ? `Side ${side}` : `Disc ${track.discNumber}`,
          isVinylSide: Boolean(side),
          tracks: [],
        };
        byKey.set(key, group);
        groups.push(group);
      }
      group.tracks.push(track);
    }
    return groups;
  }

  const discs = new Map<number, T[]>();
  for (const track of tracks) {
    const list = discs.get(track.discNumber);
    if (list) list.push(track);
    else discs.set(track.discNumber, [track]);
  }
  const multiDisc = discs.size > 1;
  return [...discs.entries()].map(([disc, discTracks]) => ({
    key: `disc:${disc}`,
    label: multiDisc ? `Disc ${disc}` : null,
    isVinylSide: false,
    tracks: discTracks,
  }));
}

export function formatTrackSlot(track: { position?: string | null; trackNumber: number }): string {
  const pos = track.position?.trim();
  if (pos && parseVinylSide(pos)) return pos.toUpperCase();
  return String(track.trackNumber).padStart(2, "0");
}
