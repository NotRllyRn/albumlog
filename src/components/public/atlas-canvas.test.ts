import { describe, expect, it } from "vitest";

import { atlasNodeRadius, defaultAtlasForces } from "./atlas-canvas";

describe("atlas-canvas helpers", () => {
  it("scales node radii monotonically with square-root weight", () => {
    const small = atlasNodeRadius(1, 100, "genre");
    const mid = atlasNodeRadius(25, 100, "genre");
    const large = atlasNodeRadius(100, 100, "genre");

    expect(small).toBeLessThan(mid);
    expect(mid).toBeLessThan(large);
    expect(atlasNodeRadius(100, 100, "artist")).toBeLessThan(large);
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
});
