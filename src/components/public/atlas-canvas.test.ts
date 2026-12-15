import { describe, expect, it } from "vitest";

import {
  assignDeduplicatedGenreCovers, atlasNodeRadius, atlasNodeScore, defaultAtlasForces, relaxAtlasOverlaps,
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
});
