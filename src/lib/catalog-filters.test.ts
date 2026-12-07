import { describe, expect, it } from "vitest";

import { emptyFilters, filtersFromParams, filtersToParams, formatDate } from "./catalog-filters";

describe("catalog filter URLs", () => {
  it("round-trips filters and omits defaults", () => {
    const filters = {
      ...emptyFilters,
      q: "Björk & friends",
      sort: "rating" as const,
      artist: ["bjork", "other"],
      genre: ["art-pop"],
      releaseType: "album",
      ratingMin: 0,
      ratingMax: 85,
      explicit: true,
      unreleased: true,
      releaseFrom: "2024-02-29",
      listenedTo: "2025-01-01",
    };

    expect(filtersToParams(emptyFilters).toString()).toBe("");
    expect(filtersFromParams(filtersToParams(filters))).toEqual(filters);
  });

  it("normalizes repeated facets and falls back on invalid values", () => {
    const params = new URLSearchParams(
      "artist=one,two&artist=two&artist=%20&sort=unknown&releaseType=constructor" +
      "&ratingMin=NaN&ratingMax=101&explicit=1&releaseFrom=2023-02-29&listenedTo=2024-13-01",
    );
    expect(filtersFromParams(params)).toEqual({ ...emptyFilters, artist: ["one", "two"] });
  });
});

describe("catalog dates", () => {
  it("preserves release date precision and formats timestamps in UTC", () => {
    expect(formatDate("2024")).toBe("2024");
    expect(formatDate("2024-06")).toBe("Jun 2024");
    expect(formatDate("2024-06-15")).toBe("Jun 15, 2024");
    expect(formatDate("2024-06-15T23:30:00-02:00")).toBe("Jun 16, 2024");
  });

  it("handles missing, impossible and legacy dates", () => {
    expect(formatDate(null)).toBe("");
    expect(formatDate("2024-13")).toBe("");
    expect(formatDate("2024-02-30")).toBe("");
    expect(formatDate("Spring 2024")).toBe("Spring 2024");
  });
});
