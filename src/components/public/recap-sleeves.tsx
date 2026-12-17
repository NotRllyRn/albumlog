import type { CSSProperties } from "react";

import { CoverArt } from "@/components/public/cover-art";
import type { Beat, Formation, RecapAlbum } from "./recap-model";

type VinylEdge = "right" | "top" | "left";

type Slot = {
  x: number;
  y: number;
  r: number;
  s: number;
  o: number;
  z: number;
  depth: 1 | 2 | 3;
  vinyl?: VinylEdge;
};

type RingSpec = {
  count: number;
  rx: number;
  ry: number;
  offsetDeg: number;
  scale: [number, number];
  opacity: [number, number];
  depth: 1 | 2 | 3;
  z: number;
  shiftX?: number;
  shiftY?: number;
  vinylEvery?: number;
  skip?: (x: number, y: number) => boolean;
};

const VINYL_EDGES: readonly VinylEdge[] = ["right", "top", "left"];

function round1(value: number) {
  return Math.round(value * 10) / 10;
}

function buildOceanFormation(rings: readonly RingSpec[]): readonly Slot[] {
  const slots: Slot[] = [];
  let globalIndex = 0;

  for (const ring of rings) {
    for (let i = 0; i < ring.count; i++) {
      const frac = i / ring.count;
      const angle = ((frac * 360 + ring.offsetDeg) * Math.PI) / 180;
      // Subtle deterministic jitter so rows feel organic like a scattered record ocean, never a rigid polygon.
      const jitterX = Math.sin(globalIndex * 2.37 + ring.depth) * 3.1;
      const jitterY = Math.cos(globalIndex * 1.93 + ring.depth * 1.4) * 2.8;
      let x = Math.cos(angle) * ring.rx + (ring.shiftX ?? 0) + jitterX;
      let y = Math.sin(angle) * ring.ry + (ring.shiftY ?? 0) + jitterY;

      // Push away from reserved clearings (e.g. bottom-center CTA on constellation).
      if (ring.skip?.(x, y)) {
        x = x >= 0 ? Math.max(x, 38) : Math.min(x, -38);
        y = y > 0 ? Math.min(y, 26) : y;
      }

      const t = (Math.sin(globalIndex * 1.71) + 1) / 2;
      const s = ring.scale[0] + (ring.scale[1] - ring.scale[0]) * t;
      const o = ring.opacity[0] + (ring.opacity[1] - ring.opacity[0]) * t;
      const r = ((globalIndex % 2 === 0 ? 1 : -1) * (4 + ((globalIndex * 7) % 13)));
      const vinyl = ring.vinylEvery && globalIndex % ring.vinylEvery === 0
        ? VINYL_EDGES[globalIndex % VINYL_EDGES.length]
        : undefined;

      slots.push({
        x: round1(x),
        y: round1(y),
        r,
        s: round1(s),
        o: round1(o),
        z: ring.z,
        depth: ring.depth,
        vinyl,
      });
      globalIndex++;
    }
  }
  return slots;
}

/**
 * 48 layered ocean-of-music slots per formation (vw/cqh offset from viewport center).
 * Sleeves stay mounted in one persistent GPU-accelerated container and glide smoothly between chapters.
 */
const FORMATIONS: Record<Formation, readonly Slot[]> = {
  // Beat 0: Lush multi-plane ocean framing the center clearing + 10 interactive physics sleeves.
  cloud: buildOceanFormation([
    { count: 12, rx: 39, ry: 34, offsetDeg: 14, scale: [0.80, 0.94], opacity: [0.46, 0.64], depth: 3, z: 3, vinylEvery: 2 },
    { count: 18, rx: 45, ry: 41, offsetDeg: 7, scale: [0.62, 0.76], opacity: [0.32, 0.46], depth: 2, z: 2, vinylEvery: 2 },
    { count: 18, rx: 50, ry: 47, offsetDeg: 21, scale: [0.48, 0.60], opacity: [0.20, 0.32], depth: 1, z: 1, vinylEvery: 3 },
  ]),
  // Beat 1: Abundant darkroom ocean wrapping the editorial list & 3D flip deck.
  cascade: buildOceanFormation([
    { count: 12, rx: 38, ry: 36, offsetDeg: -10, shiftX: 10, scale: [0.76, 0.90], opacity: [0.38, 0.54], depth: 3, z: 3, vinylEvery: 2 },
    { count: 18, rx: 46, ry: 42, offsetDeg: 12, shiftX: 5, scale: [0.60, 0.74], opacity: [0.28, 0.42], depth: 2, z: 2, vinylEvery: 2 },
    { count: 18, rx: 51, ry: 48, offsetDeg: 26, shiftX: 0, scale: [0.46, 0.58], opacity: [0.18, 0.28], depth: 1, z: 1, vinylEvery: 3 },
  ]),
  // Beat 2: Rich perimeter amphitheater ocean surrounding the spinning audio-wired turntable.
  spotlight: buildOceanFormation([
    { count: 12, rx: 42, ry: 37, offsetDeg: 8, scale: [0.72, 0.86], opacity: [0.36, 0.50], depth: 3, z: 3, vinylEvery: 2 },
    { count: 18, rx: 48, ry: 43, offsetDeg: 19, scale: [0.58, 0.72], opacity: [0.26, 0.38], depth: 2, z: 2, vinylEvery: 2 },
    { count: 18, rx: 52, ry: 48, offsetDeg: 4, scale: [0.46, 0.58], opacity: [0.16, 0.26], depth: 1, z: 1, vinylEvery: 3 },
  ]),
  // Beat 3: Outer orbital ocean keeping center wave & bottom-center CTA clear while sleeves glow around the edges.
  constellation: buildOceanFormation([
    {
      count: 12, rx: 42, ry: 38, offsetDeg: 16, scale: [0.72, 0.86], opacity: [0.38, 0.52], depth: 3, z: 3, vinylEvery: 2,
      skip: (x, y) => Math.abs(x) < 26 && y > 18,
    },
    {
      count: 18, rx: 48, ry: 43, offsetDeg: 6, scale: [0.58, 0.70], opacity: [0.28, 0.40], depth: 2, z: 2, vinylEvery: 2,
      skip: (x, y) => Math.abs(x) < 28 && y > 20,
    },
    {
      count: 18, rx: 52, ry: 47, offsetDeg: 25, scale: [0.46, 0.58], opacity: [0.18, 0.28], depth: 1, z: 1, vinylEvery: 3,
      skip: (x, y) => Math.abs(x) < 30 && y > 22,
    },
  ]),
  // Beat 4: Lush horizon ocean framing the interactive 6-sleeve finale rack.
  rack: buildOceanFormation([
    { count: 12, rx: 43, ry: 39, offsetDeg: 10, scale: [0.68, 0.82], opacity: [0.32, 0.46], depth: 3, z: 3, vinylEvery: 2 },
    { count: 18, rx: 49, ry: 44, offsetDeg: 22, scale: [0.56, 0.68], opacity: [0.22, 0.34], depth: 2, z: 2, vinylEvery: 2 },
    { count: 18, rx: 53, ry: 49, offsetDeg: 3, scale: [0.44, 0.56], opacity: [0.15, 0.24], depth: 1, z: 1, vinylEvery: 3 },
  ]),
};

export function RecapSleeves({ albums, beat }: { albums: RecapAlbum[]; beat: Beat }) {
  const slots = FORMATIONS[beat.formation];
  const focus = beat.focusIds ?? (beat.heroAlbum ? [beat.heroAlbum.id] : []);
  const priority = (album: RecapAlbum) => {
    const index = focus.indexOf(album.id);
    return index < 0 ? focus.length : index;
  };
  const visible = albums
    .filter((album) => !beat.foregroundIds?.includes(album.id))
    .sort((a, b) => priority(a) - priority(b))
    .slice(0, slots.length);

  if (visible.length === 0) return null;

  return (
    <div className="rc-stage" aria-hidden="true">
      {visible.map((album, index) => {
        const slot = slots[index];
        return (
          <div
            key={album.id}
            className="rc-float-sleeve"
            data-depth={slot.depth}
            data-slot={index}
            data-vinyl={slot.vinyl}
            style={{
              "--sx": slot.x,
              "--sy": slot.y,
              "--sr": slot.r,
              "--ss": slot.s,
              "--so": slot.o,
              "--sz": slot.z,
              "--depth-px": `${slot.depth * 7}px`,
              "--delay": `${Math.min(index, 14) * 16}ms`,
            } as CSSProperties}
          >
            {slot.vinyl && <span className="rc-float-vinyl" />}
            <span className="rc-float-art">
              <CoverArt album={album} artists={album.artists} sizes="168px" thumbWidth={192} eager={index < 12} />
            </span>
          </div>
        );
      })}
    </div>
  );
}
