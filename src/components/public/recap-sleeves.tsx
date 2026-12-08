import type { CSSProperties } from "react";

import { CoverArt } from "@/components/public/cover-art";
import type { Beat, Formation, RecapAlbum } from "./recap-model";

type Slot = { x: number; y: number; r: number; s: number; o: number; z: number; depth: 1 | 2 | 3 };

/**
 * 16 hand-tuned gallery slots per formation (vw/vh offset from viewport center).
 * Sleeves stay mounted in one persistent container and glide between slots via GPU transform + opacity.
 */
const FORMATIONS: Record<Formation, readonly Slot[]> = {
  // Perimeter darkroom cloud: wide calm center clearing for headline + big archive number.
  cloud: [
    { x: -38, y: -27, r: -7, s: 1.04, o: 0.88, z: 3, depth: 3 },
    { x: 37, y: -25, r: 6, s: 1.06, o: 0.9, z: 3, depth: 3 },
    { x: -37, y: 24, r: 5, s: 0.98, o: 0.84, z: 3, depth: 3 },
    { x: 38, y: 23, r: -6, s: 1.02, o: 0.86, z: 3, depth: 3 },
    { x: -24, y: -36, r: 4, s: 0.78, o: 0.56, z: 2, depth: 2 },
    { x: 22, y: -37, r: -5, s: 0.76, o: 0.54, z: 2, depth: 2 },
    { x: -45, y: -2, r: -11, s: 0.82, o: 0.62, z: 2, depth: 2 },
    { x: 45, y: -1, r: 9, s: 0.84, o: 0.64, z: 2, depth: 2 },
    { x: -21, y: 37, r: -4, s: 0.76, o: 0.52, z: 2, depth: 2 },
    { x: 23, y: 36, r: 5, s: 0.78, o: 0.54, z: 2, depth: 2 },
    { x: -1, y: -42, r: -2, s: 0.62, o: 0.28, z: 1, depth: 1 },
    { x: 2, y: 42, r: 3, s: 0.62, o: 0.28, z: 1, depth: 1 },
    { x: -31, y: -8, r: 8, s: 0.66, o: 0.34, z: 1, depth: 1 },
    { x: 31, y: 7, r: -9, s: 0.66, o: 0.34, z: 1, depth: 1 },
    { x: -47, y: 34, r: -14, s: 0.64, o: 0.26, z: 1, depth: 1 },
    { x: 47, y: -34, r: 12, s: 0.64, o: 0.26, z: 1, depth: 1 },
  ],
  // Sweeping diagonal cascade across the right gallery stage; left column stays clear for editorial copy.
  cascade: [
    { x: 18, y: -6, r: -4, s: 1.24, o: 0.96, z: 4, depth: 3 },
    { x: 34, y: -20, r: 5, s: 1.06, o: 0.88, z: 3, depth: 3 },
    { x: 31, y: 18, r: 4, s: 1.02, o: 0.86, z: 3, depth: 3 },
    { x: 10, y: 24, r: -7, s: 0.9, o: 0.74, z: 2, depth: 2 },
    { x: 45, y: -4, r: 10, s: 0.86, o: 0.64, z: 2, depth: 2 },
    { x: 21, y: -32, r: -8, s: 0.8, o: 0.56, z: 2, depth: 2 },
    { x: 43, y: 30, r: -6, s: 0.76, o: 0.46, z: 2, depth: 2 },
    { x: 4, y: -35, r: 7, s: 0.68, o: 0.34, z: 1, depth: 1 },
    { x: 47, y: -34, r: 14, s: 0.66, o: 0.3, z: 1, depth: 1 },
    { x: 20, y: 39, r: 5, s: 0.66, o: 0.3, z: 1, depth: 1 },
    { x: -44, y: -35, r: -12, s: 0.6, o: 0.2, z: 1, depth: 1 },
    { x: -45, y: 36, r: 9, s: 0.6, o: 0.2, z: 1, depth: 1 },
    { x: -16, y: -43, r: -5, s: 0.56, o: 0.16, z: 1, depth: 1 },
    { x: -18, y: 44, r: 6, s: 0.56, o: 0.16, z: 1, depth: 1 },
    { x: 38, y: -40, r: -11, s: 0.58, o: 0.22, z: 1, depth: 1 },
    { x: 49, y: 12, r: 15, s: 0.62, o: 0.24, z: 1, depth: 1 },
  ],
  // Orbital constellation echoing the similarity graph while leaving the center-right open for the Sonic Bridge.
  constellation: [
    { x: 41, y: -30, r: 6, s: 0.78, o: 0.52, z: 2, depth: 2 },
    { x: 43, y: 24, r: -7, s: 0.8, o: 0.54, z: 2, depth: 2 },
    { x: -42, y: -28, r: -8, s: 0.74, o: 0.44, z: 2, depth: 2 },
    { x: -43, y: 28, r: 7, s: 0.74, o: 0.44, z: 2, depth: 2 },
    { x: 16, y: -37, r: -4, s: 0.7, o: 0.42, z: 2, depth: 2 },
    { x: 14, y: 38, r: 5, s: 0.7, o: 0.42, z: 2, depth: 2 },
    { x: -16, y: -40, r: 4, s: 0.62, o: 0.28, z: 1, depth: 1 },
    { x: -18, y: 41, r: -5, s: 0.62, o: 0.28, z: 1, depth: 1 },
    { x: 48, y: -2, r: 10, s: 0.66, o: 0.34, z: 1, depth: 1 },
    { x: -48, y: 1, r: -10, s: 0.62, o: 0.24, z: 1, depth: 1 },
    { x: 31, y: -41, r: -9, s: 0.58, o: 0.24, z: 1, depth: 1 },
    { x: 31, y: 41, r: 8, s: 0.58, o: 0.24, z: 1, depth: 1 },
    { x: -32, y: -41, r: 6, s: 0.54, o: 0.2, z: 1, depth: 1 },
    { x: -32, y: 42, r: -6, s: 0.54, o: 0.2, z: 1, depth: 1 },
    { x: 1, y: -44, r: -3, s: 0.54, o: 0.2, z: 1, depth: 1 },
    { x: 1, y: 44, r: 3, s: 0.54, o: 0.2, z: 1, depth: 1 },
  ],
  // Quiet outer perimeter halo so the single Hero Vinyl Spotlight commands the room.
  spotlight: [
    { x: -45, y: -33, r: -9, s: 0.62, o: 0.2, z: 1, depth: 1 },
    { x: 45, y: -33, r: 8, s: 0.62, o: 0.2, z: 1, depth: 1 },
    { x: -45, y: 33, r: 7, s: 0.62, o: 0.2, z: 1, depth: 1 },
    { x: 45, y: 33, r: -8, s: 0.62, o: 0.2, z: 1, depth: 1 },
    { x: -24, y: -42, r: 4, s: 0.54, o: 0.14, z: 1, depth: 1 },
    { x: 24, y: -42, r: -4, s: 0.54, o: 0.14, z: 1, depth: 1 },
    { x: -24, y: 43, r: -5, s: 0.54, o: 0.14, z: 1, depth: 1 },
    { x: 24, y: 43, r: 5, s: 0.54, o: 0.14, z: 1, depth: 1 },
    { x: -49, y: 0, r: -12, s: 0.56, o: 0.16, z: 1, depth: 1 },
    { x: 49, y: 0, r: 11, s: 0.56, o: 0.16, z: 1, depth: 1 },
    { x: 0, y: -45, r: -2, s: 0.5, o: 0.12, z: 1, depth: 1 },
    { x: 0, y: 46, r: 2, s: 0.5, o: 0.12, z: 1, depth: 1 },
    { x: -37, y: -15, r: 6, s: 0.52, o: 0.12, z: 1, depth: 1 },
    { x: 37, y: 15, r: -6, s: 0.52, o: 0.12, z: 1, depth: 1 },
    { x: -37, y: 18, r: -7, s: 0.52, o: 0.12, z: 1, depth: 1 },
    { x: 37, y: -18, r: 7, s: 0.52, o: 0.12, z: 1, depth: 1 },
  ],
  // Soft horizon backdrop while the foreground interactive Crate Rack takes over.
  rack: [
    { x: -44, y: -36, r: -8, s: 0.62, o: 0.18, z: 1, depth: 1 },
    { x: -24, y: -40, r: 4, s: 0.58, o: 0.15, z: 1, depth: 1 },
    { x: -4, y: -42, r: -3, s: 0.56, o: 0.14, z: 1, depth: 1 },
    { x: 18, y: -41, r: 5, s: 0.58, o: 0.15, z: 1, depth: 1 },
    { x: 41, y: -35, r: -7, s: 0.62, o: 0.18, z: 1, depth: 1 },
    { x: -47, y: -10, r: -11, s: 0.58, o: 0.14, z: 1, depth: 1 },
    { x: 47, y: -10, r: 10, s: 0.58, o: 0.14, z: 1, depth: 1 },
    { x: -46, y: 36, r: 8, s: 0.58, o: 0.14, z: 1, depth: 1 },
    { x: 46, y: 36, r: -8, s: 0.58, o: 0.14, z: 1, depth: 1 },
    { x: -22, y: 42, r: -4, s: 0.54, o: 0.12, z: 1, depth: 1 },
    { x: 22, y: 42, r: 4, s: 0.54, o: 0.12, z: 1, depth: 1 },
    { x: 0, y: 45, r: 2, s: 0.5, o: 0.1, z: 1, depth: 1 },
    { x: -35, y: -22, r: 7, s: 0.52, o: 0.12, z: 1, depth: 1 },
    { x: 35, y: -22, r: -7, s: 0.52, o: 0.12, z: 1, depth: 1 },
    { x: -38, y: 18, r: -6, s: 0.52, o: 0.1, z: 1, depth: 1 },
    { x: 38, y: 18, r: 6, s: 0.52, o: 0.1, z: 1, depth: 1 },
  ],
};

export function RecapSleeves({ albums, beat, litId = null }: { albums: RecapAlbum[]; beat: Beat; litId?: string | null }) {
  const slots = FORMATIONS[beat.formation];
  const focus = beat.focusIds ?? (beat.heroAlbum ? [beat.heroAlbum.id] : []);
  const priority = (album: RecapAlbum) => {
    const index = focus.indexOf(album.id);
    return index < 0 ? focus.length : index;
  };
  const visible = albums.filter(album => !beat.foregroundIds?.includes(album.id))
    .sort((a, b) => priority(a) - priority(b));
  const hasLit = Boolean(litId && visible.some(album => album.id === litId));
  return (
    <div className="rc-stage" data-lit={hasLit || undefined} aria-hidden="true">
      {visible.map((album, index) => {
        const slot = slots[index];
        return (
          <div
            key={album.id}
            className="rc-float-sleeve"
            data-depth={slot.depth}
            data-slot={index}
            data-lit={litId === album.id || undefined}
            style={{
              "--sx": slot.x, "--sy": slot.y, "--sr": slot.r, "--ss": slot.s,
              "--so": slot.o, "--sz": slot.z, "--depth-px": `${slot.depth * 8}px`,
              "--delay": `${Math.min(index, 10) * 20}ms`,
            } as CSSProperties}
          >
            <CoverArt album={album} artists={album.artists} sizes="240px" eager={index < 8} />
          </div>
        );
      })}
    </div>
  );
}
