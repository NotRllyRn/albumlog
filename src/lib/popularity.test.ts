import { describe, expect, it } from "vitest";

import { combinePopularityScore, popularityFocusLabel, popularityWeight } from "./popularity";

describe("popularityWeight", () => {
  it("gives equal weights at the balanced midpoint regardless of trackSpread", () => {
    expect([0, 1, 2].map((rank) => popularityWeight(rank, 3, 50))).toEqual([1, 1, 1]);
    expect(popularityWeight(1, 3, 50, 0.8)).toBe(1);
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

  it("uses trackSpread to favor hit-bearing records at high focus and low-spread cuts at low focus", () => {
    expect(popularityWeight(1, 3, 100, 0.8)).toBeGreaterThan(popularityWeight(1, 3, 100, 0.1));
    expect(popularityWeight(1, 3, 0, 0.1)).toBeGreaterThan(popularityWeight(1, 3, 0, 0.8));
  });
});

describe("combinePopularityScore", () => {
  it("blends Last.fm and Deezer 50/50 and incorporates track-level popularity", () => {
    expect(combinePopularityScore({
      lastfmPct: 0.8, deezerPct: 0.4, trackMedianPct: 0.6, trackPeakPct: 0.9,
    })).toBeCloseTo(0.75 * 0.6 + 0.25 * (0.6 * 0.6 + 0.4 * 0.9), 6);
  });

  it("gracefully falls back when one provider or track stats are missing", () => {
    expect(combinePopularityScore({ lastfmPct: 0.7, deezerPct: null, trackMedianPct: null, trackPeakPct: null })).toBeCloseTo(0.7);
    expect(combinePopularityScore({ lastfmPct: null, deezerPct: 0.5, trackMedianPct: null, trackPeakPct: null })).toBeCloseTo(0.5);
    expect(combinePopularityScore({ lastfmPct: null, deezerPct: null, trackMedianPct: null, trackPeakPct: null })).toBeNull();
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
