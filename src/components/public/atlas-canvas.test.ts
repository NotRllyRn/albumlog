import { describe, expect, it } from "vitest";

import {
  assignDeduplicatedGenreCovers, atlasNodeRadius, atlasNodeScore, atlasOverviewFactor,
  atlasWeightNorm, defaultAtlasForces, pickAtlasLabelPlacement, relaxAtlasOverlaps,
  selectAtlasLandmarks,
} from "@/lib/atlas-layout";

describe("atlas-layout helpers", () => {
  it("scales node radii strongly with count + connections so hubs stand out clearly", () => {
    const maxScore = atlasNodeScore(500, 40, "genre");
    const leaf = atlasNodeRadius(1, maxScore, "genre", 1);
    const hub = atlasNodeRadius(100, maxScore, "genre", 28);
    const mega = atlasNodeRadius(500, maxScore, "genre", 40);

    expect(leaf).toBeGreaterThanOrEqual(12);
    expect(hub - leaf).toBeGreaterThan(20);
    expect(mega).toBeGreaterThan(hub);
    expect(atlasNodeRadius(20, maxScore, "genre", 25)).toBeGreaterThan(atlasNodeRadius(20, maxScore, "genre", 2));
    // Artists use a tighter, more breathable scale than genres.
    expect(atlasNodeRadius(500, maxScore, "artist", 40)).toBeLessThan(mega);
  });

  it("relaxes overlapping nodes apart by their visual radii plus padding", () => {
    const ids = ["a", "b", "c"];
    const positions = { a: [0, 0] as [number, number], b: [5, 0] as [number, number], c: [0, 5] as [number, number] };
    const radii = new Map([["a", 40], ["b", 25], ["c", 20]]);
    const relaxed = relaxAtlasOverlaps(ids, positions, radii, 15, 40);

    const dist = (u: string, v: string) => Math.hypot(relaxed[u][0] - relaxed[v][0], relaxed[u][1] - relaxed[v][1]);
    expect(dist("a", "b")).toBeGreaterThanOrEqual(40 + 25 + 14);
    expect(dist("a", "c")).toBeGreaterThanOrEqual(40 + 20 + 14);
    expect(dist("b", "c")).toBeGreaterThanOrEqual(25 + 20 + 14);
  });

  it("provides finite positive force presets for both genre and artist atlases", () => {
    for (const variant of ["genre", "artist"] as const) {
      const forces = defaultAtlasForces(variant);
      expect(forces.centerStrength).toBeGreaterThan(0);
      expect(forces.repelStrength).toBeGreaterThan(0);
      expect(forces.linkStrength).toBeGreaterThan(0);
      expect(forces.linkDistance).toBeGreaterThan(0);
    }
  });

  it("deduplicates primary genre covers across genres and falls back only when forced", () => {
    const genres = [
      { id: "big", name: "Electronic", albumCount: 500 },
      { id: "mid", name: "House", albumCount: 80 },
      { id: "niche", name: "French House", albumCount: 5 },
      { id: "forced", name: "Solo Microgenre", albumCount: 1 },
    ];
    const mk = (slug: string) => ({ slug, title: slug, coverPath: `${slug}.jpg`, coverUrl: null, rating: 90 });
    const candidates = new Map([
      ["forced", [mk("discovery")]],
      ["niche", [mk("discovery"), mk("homework")]],
      ["mid", [mk("discovery"), mk("homework"), mk("ram")]],
      ["big", [mk("discovery"), mk("homework"), mk("ram"), mk("saw85")]],
    ]);

    const assigned = assignDeduplicatedGenreCovers(genres, candidates);
    const primaries = genres.map((g) => assigned.get(g.id)![0].slug);
    expect(new Set(primaries).size).toBe(4);
    expect(assigned.get("forced")![0].slug).toBe("discovery");
    expect(assigned.get("niche")![0].slug).toBe("homework");
    expect(assigned.get("mid")![0].slug).toBe("ram");
    expect(assigned.get("big")![0].slug).toBe("saw85");

    const forcedOnly = assignDeduplicatedGenreCovers(
      [
        { id: "a", name: "Alpha", albumCount: 1 },
        { id: "b", name: "Beta", albumCount: 1 },
      ],
      new Map([
        ["a", [mk("only-one")]],
        ["b", [mk("only-one")]],
      ]),
    );
    expect(forcedOnly.get("a")![0].slug).toBe("only-one");
    expect(forcedOnly.get("b")![0].slug).toBe("only-one");
  });

  it("promotes top landmarks without screen-space overlap and lets runners-up emerge on zoom", () => {
    expect(atlasWeightNorm(1, 15)).toBe(0);
    expect(atlasWeightNorm(15, 15)).toBe(1);
    expect(atlasWeightNorm(785, 785)).toBe(1);

    expect(atlasOverviewFactor(0.018, 0.018)).toBe(1);
    expect(atlasOverviewFactor(0.009, 0.018)).toBe(1);
    expect(atlasOverviewFactor(0.18, 0.018)).toBe(0);
    expect(atlasOverviewFactor(0.054, 0.018)).toBeGreaterThan(0.4);
    expect(atlasOverviewFactor(0.054, 0.018)).toBeLessThan(0.6);

    const candidates = [
      { id: "top", x: 500, y: 400, baseR: 3.5, weight: 15, weightNorm: 1, degree: 5 },
      { id: "crowded-2", x: 515, y: 405, baseR: 3.2, weight: 14, weightNorm: 0.97, degree: 4 },
      { id: "far-3", x: 760, y: 400, baseR: 3.0, weight: 10, weightNorm: 0.85, degree: 3 },
      { id: "leaf", x: 250, y: 250, baseR: 2.0, weight: 1, weightNorm: 0, degree: 1 },
    ];

    const overview = selectAtlasLandmarks(candidates, {
      variant: "artist",
      overviewFactor: 1,
      farOutScale: 1,
      width: 1200,
      height: 900,
    });
    expect(overview.radii.get("top")).toBeGreaterThanOrEqual(18);
    expect(overview.radii.has("crowded-2")).toBe(false); // collides with #1 at overview
    expect(overview.radii.has("far-3")).toBe(true); // clear on screen -> promoted
    expect(overview.radii.has("leaf")).toBe(false); // 1-album tail stays quiet

    // After zooming in 4x, screen separation between top and crowded-2 quadruples -> both promote cleanly.
    const zoomed = selectAtlasLandmarks(
      candidates.map((c) => ({ ...c, x: 500 + (c.x - 500) * 4, y: 400 + (c.y - 400) * 4 })),
      { variant: "artist", overviewFactor: 0.4, farOutScale: 1, width: 1200, height: 900 },
    );
    expect(zoomed.radii.has("top")).toBe(true);
    expect(zoomed.radii.has("crowded-2")).toBe(true);
  });

  it("places labels across 4 cardinal positions to avoid covering other landmark portraits", () => {
    const landmarkDiscs = [
      { id: "a", x: 400, y: 300, r: 18 },
      // Blocking portrait directly below 'a' where default below-label would land.
      { id: "blocker", x: 400, y: 336, r: 16 },
    ];
    const placed = pickAtlasLabelPlacement(
      { id: "a", x: 400, y: 300, r: 18 },
      { w: 90, h: 17 },
      { width: 1200, height: 900 },
      [],
      landmarkDiscs,
      false,
    );
    expect(placed).not.toBeNull();
    // Should flip above 'a' instead of covering 'blocker' below.
    expect(placed!.y + placed!.h).toBeLessThan(300 - 18);
  });

  it("keeps broad active filter matches bounded by landmark count and collision clearance", () => {
    const denseMatches = Array.from({ length: 450 }, (_, i) => ({
      id: `rock-${i}`,
      x: 100 + (i % 30) * 34,
      y: 100 + Math.floor(i / 30) * 45,
      baseR: 3.2,
      weight: 10 - (i % 8),
      weightNorm: 0.7,
      degree: 4,
      matched: true,
    }));

    const result = selectAtlasLandmarks(denseMatches, {
      variant: "artist",
      overviewFactor: 1,
      farOutScale: 1,
      width: 1280,
      height: 800,
      filterActive: true,
    });
    expect(result.radii.size).toBeGreaterThan(0);
    expect(result.radii.size).toBeLessThanOrEqual(26);
  });
});
