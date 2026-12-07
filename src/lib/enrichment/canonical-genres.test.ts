import { describe, expect, it } from "vitest";

import { bundledGenreAllowlist, canonicalizeGenre, normalizeGenreKey } from "./canonical-genres";

describe("MusicBrainz genre allowlist", () => {
  it.each([
    "420", "2010s", "2015 single", "21 savage", "1001 albums you must hear before you die", "2-20-19", "4", "8",
  ])("rejects the Last.fm tag %s", (tag) => {
    expect(canonicalizeGenre(tag, bundledGenreAllowlist)).toBeNull();
  });

  it.each([
    ["Hip-Hop", "hip hop"],
    ["  Indie   Rock ", "indie rock"],
    ["Shoegaze", "shoegaze"],
    ["Drum & Bass", "drum and bass"],
    ["R&B", "r&b"],
    ["rnb", "r&b"],
    ["synth–pop", "synth-pop"],
    ["synth pop", "synth-pop"],
    ["kasékò", "kasékò"],
    ["kaseko", "kaseko"],
  ])("canonicalizes %s to %s", (tag, expected) => {
    expect(normalizeGenreKey(tag)).toBe(normalizeGenreKey(expected));
    expect(canonicalizeGenre(tag, bundledGenreAllowlist)).toBe(expected);
  });

  it("uses the supplied list for strict matches", () => {
    const allowlist = new Map([["indie rock", "Indie Rock"]]);
    expect(canonicalizeGenre("indie-rock", allowlist)).toBe("Indie Rock");
    expect(canonicalizeGenre("shoegaze", allowlist)).toBeNull();
    expect(canonicalizeGenre("indie-rock albums", allowlist)).toBeNull();
  });

  it("uses the same key for Greek casing that changes composition", () => {
    expect(normalizeGenreKey("Ώͅ")).toBe(normalizeGenreKey("ῴ"));
  });
});
