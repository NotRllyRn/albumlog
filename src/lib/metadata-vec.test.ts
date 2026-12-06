import { describe, expect, it } from "vitest";

import { computeMetadataVector } from "./metadata-vec";

function cosine(left: number[], right: number[]) {
  return left.reduce((score, value, index) => score + value * right[index], 0);
}

describe("computeMetadataVector", () => {
  it("builds a deterministic 384-dimensional unit vector with signed weights", () => {
    const input = {
      genres: [{ name: "Ambient", weight: 0.9 }, { name: "Drone" }],
      artists: [{ id: "artist-1", name: "Björk" }],
      releaseDate: "1997-09-22",
      releaseType: "album",
      reviewBody: "The spacious drones feel weightless.",
      notes: "Sparse textures",
    };
    const vector = computeMetadataVector(input);
    expect(vector).toHaveLength(384);
    expect(Math.hypot(...vector)).toBeCloseTo(1, 10);
    expect(vector.some((value) => value < 0)).toBe(true);
    expect(vector).toEqual(computeMetadataVector({
      ...input,
      genres: [...input.genres].reverse(),
      artists: [{ id: "artist-1", name: " BJORK " }],
      releaseYear: 1997,
    }));
  });

  it("gives matching weighted genres more influence than shared release type or era", () => {
    const metadata = { releaseType: "album", releaseYear: 1997 };
    const ambient = computeMetadataVector({ ...metadata, genres: [{ name: "ambient", weight: 1 }] });
    const close = computeMetadataVector({
      ...metadata, releaseYear: 2001, genres: [{ name: "Ambient" }, { name: "drone", weight: 0.2 }],
    });
    const distant = computeMetadataVector({ ...metadata, genres: [{ name: "salsa", weight: 1 }] });
    expect(cosine(ambient, close)).toBeGreaterThan(cosine(ambient, distant) + 0.6);
  });

  it("smooths neighboring decades", () => {
    const vector = (releaseYear: number) => computeMetadataVector({ releaseYear });
    expect(cosine(vector(1999), vector(2000))).toBeGreaterThan(cosine(vector(1999), vector(1950)));
  });

  it("keeps text bigrams and filters stopwords from reviews and notes", () => {
    const review = computeMetadataVector({ reviewBody: "A bright and glassy sound" });
    expect(review).toEqual(computeMetadataVector({ notes: "bright glassy sound" }));
    expect(cosine(review, computeMetadataVector({ notes: "sound glassy bright" }))).toBeLessThan(0.9);
  });

  it("returns a zero vector for empty input or unusable weights", () => {
    expect(computeMetadataVector({
      genres: [{ name: "ambient", weight: 0 }, { name: "drone", weight: Infinity }],
      notes: "the and a",
    })).toEqual(new Array<number>(384).fill(0));
  });
});
