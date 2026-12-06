import { describe, expect, it } from "vitest";

import { popularityFocusLabel, popularityWeight } from "./popularity";

describe("popularityWeight", () => {
  it("gives equal weights at the balanced midpoint", () => {
    expect([0, 1, 2].map((rank) => popularityWeight(rank, 3, 50))).toEqual([1, 1, 1]);
  });

  it.each([0, 50, 100])("keeps a single record neutral at focus %i", (focus) => {
    expect(popularityWeight(0, 1, focus)).toBe(1);
  });

  it("reverses the weighting when switching between hits and deep cuts", () => {
    const ranks = [0, 1, 2];
    const hits = ranks.map((rank) => popularityWeight(rank, 3, 100));
    const deepCuts = ranks.map((rank) => popularityWeight(rank, 3, 0));
    expect(hits[0]).toBeGreaterThan(hits[1]);
    expect(hits[1]).toBeGreaterThan(hits[2]);
    expect(deepCuts).toEqual([...hits].reverse());
  });
});

describe("popularityFocusLabel", () => {
  it.each([
    [33, "Deep cuts"],
    [34, "Balanced"],
    [66, "Balanced"],
    [67, "Popular"],
  ])("labels focus %i as %s", (focus, label) => {
    expect(popularityFocusLabel(focus)).toBe(label);
  });
});
