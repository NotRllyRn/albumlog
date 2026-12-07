import { describe, expect, it } from "vitest";

import { groupDuplicateEditions } from "./album-duplicates";
import { normalizeBaseAlbumTitle, normalizeExactTitle, sameAlbumCredits } from "./album-identity";

describe("edition title matching", () => {
  it.each([
    " (Deluxe)", " (Deluxe Edition)", " (Super Deluxe)", " (Expanded Edition)", " (Remastered)",
    " (2023 Remaster)", " (25th Anniversary Edition)", " (Bonus Track Version)", " (Complete)",
    " [Deluxe]", " - Remastered", "—Remastered", "-Remastered", " +", " (Deluxe) [2011 Remastered] +",
    " − Remastered (2021)", " ‑ Remaster [2021]", " (Remastered) (2021)", " (Remastered (2021))",
  ])("strips %s", (suffix) => {
    expect(normalizeBaseAlbumTitle("  The   Record" + suffix)).toBe("the record");
  });

  it("folds imported punctuation, width, whitespace and format characters while preserving exact editions", () => {
    expect(normalizeExactTitle("\uFEFFＤｏｎ‘ｔ\u200f  \tBe — “Dumb”\u200b (Deluxe)\u200e"))
      .toBe(`don't be-"dumb" (deluxe)`);
    expect(normalizeExactTitle("Settle (Special Edition)")).not.toBe(normalizeExactTitle("Settle"));
    expect(normalizeBaseAlbumTitle("Don’t Be Dumb\u200f [Special Edition]")).toBe("don't be dumb");
    expect(normalizeExactTitle("Cafe\u200f\u0301")).toBe("café");
  });

  it("preserves named editions and meaningful punctuation when stripping would change the base title", () => {
    for (const [input, expected] of [
      ["(Deluxe)", "(deluxe)"], ["+", "+"], ["C++", "c++"], ["Remastered", "remastered"],
      ["A Record (Live)", "a record (live)"], ["A Record (Deluxe Dreams)", "a record (deluxe dreams)"],
      ["Night - Day", "night-day"], ["The Record (2021)", "the record (2021)"],
    ]) expect(normalizeBaseAlbumTitle(input)).toBe(expected);
  });

  it("folds all supported hyphens and dashes in exact titles", () => {
    for (const dash of "‐‑‒–—―−") expect(normalizeExactTitle(`A${dash}B (Remastered)`)).toBe("a-b (remastered)");
  });

  it("folds separator spacing consistently for exact and base titles", () => {
    expect(normalizeExactTitle("Record - Deluxe")).toBe(normalizeExactTitle("Record—Deluxe"));
    expect(normalizeBaseAlbumTitle("Record - Deluxe")).toBe(normalizeBaseAlbumTitle("Record—Deluxe"));
  });
});

describe("duplicate edition groups", () => {
  it("unions a release-group match and a normalized-title match, independent of input order", () => {
    const standard = { id: "1", title: "The Record", artistName: "An Artist", mbid: "release-group" };
    const deluxe = { id: "2", title: "The Record (Deluxe)", artistName: "  An ARTIST ", mbid: null };
    const reissue = { id: "3", title: "Another title", artistName: null, mbid: "release-group" };
    const unrelated = { id: "4", title: "The Record", artistName: "Someone else", mbid: null };
    const data = [standard, deluxe, reissue, unrelated];
    const groups = groupDuplicateEditions(data);
    expect(groups).toMatchObject([{ albumIds: ["1", "2", "3"], title: "The Record", matchReason: "both" }]);
    expect(groupDuplicateEditions(data.reverse())).toEqual(groups);
  });

  it("uses matching release groups without artist credits and skips title-only matches without credits", () => {
    const record = { artistName: null, title: "Greatest Hits", mbid: null };
    expect(groupDuplicateEditions([
      { ...record, id: "1", mbid: "group" }, { ...record, id: "2", mbid: "group" }, { ...record, id: "3" },
    ])).toMatchObject([{ albumIds: ["1", "2"], matchReason: "mbid" }]);
    expect(groupDuplicateEditions([{ ...record, id: "1" }, { ...record, id: "2" }])).toEqual([]);
  });

  it("groups stylized and straight Spotify credits with normalized title editions", () => {
    expect(groupDuplicateEditions([
      { id: "1", title: "Don’t Be Dumb\u200e", artistName: "ASAP Rocky", mbid: null },
      { id: "2", title: "Don't Be Dumb [Special Edition]", artistName: "A$AP Rocky", mbid: null },
      { id: "3", title: "Don't Be Dumb", artistName: "Another Artist", mbid: null },
    ])).toMatchObject([{ albumIds: ["1", "2"], title: "Don’t Be Dumb", matchReason: "title" }]);
  });

  it("separates known homonyms even with a shared MusicBrainz key and an unidentified bridge", () => {
    const editions = [
      { id: "1", title: "The Record", artistName: "An Artist", artistSpotifyId: "different-1", mbid: "group" },
      { id: "2", title: "The Record (Deluxe)", artistName: "An Artist", artistSpotifyId: "different-1", mbid: null },
      { id: "3", title: "The Record", artistName: "An Artist", artistSpotifyId: "different-2", mbid: "group" },
      { id: "4", title: "The Record (Deluxe)", artistName: "An Artist", artistSpotifyId: "different-2", mbid: null },
      { id: "5", title: "The Record", artistName: "An Artist", artistSpotifyId: null, mbid: "group" },
    ];
    const groups = groupDuplicateEditions(editions);
    expect(groupDuplicateEditions(editions.toReversed())).toEqual(groups);
    expect(groups).toHaveLength(2);
    expect(new Set(groups.map(({ groupKey }) => groupKey)).size).toBe(2);
    for (const group of groups) {
      expect(new Set(group.editions.flatMap(({ artistSpotifyId }) => artistSpotifyId ? [artistSpotifyId] : [])).size).toBe(1);
    }
    const titleOnly = groupDuplicateEditions(editions.map((edition) => ({ ...edition, mbid: null })));
    expect(titleOnly).toHaveLength(2);
    expect(new Set(titleOnly.map(({ groupKey }) => groupKey)).size).toBe(2);
  });

  it("keeps incompatible collaborations separate even through a shared lead-only entry", () => {
    const credit = (name: string) => ({ artistName: name, artistSpotifyId: name.toLowerCase() });
    const lead = credit("Lead");
    const bob = credit("Bob");
    const carol = credit("Carol");
    expect(sameAlbumCredits([lead, bob], [carol, lead])).toBe(false);
    expect(sameAlbumCredits([lead, bob], [bob, lead])).toBe(true);
    expect(sameAlbumCredits([lead, bob], [carol, bob, lead])).toBe(false);
    expect(sameAlbumCredits([carol, bob, lead], [lead, bob])).toBe(false);
    expect(sameAlbumCredits([lead], [lead, bob])).toBe(false);
    expect(sameAlbumCredits([lead], [{ ...lead, artistSpotifyId: null }])).toBe(true);
    const roster = (second: typeof bob) => [lead, second];
    const releases = [
      { id: "1", title: "The Record", primaryCredits: roster(bob) },
      { id: "2", title: "The Record (Deluxe)", primaryCredits: roster(bob).toReversed() },
      { id: "3", title: "The Record", primaryCredits: [lead] },
      { id: "4", title: "The Record", primaryCredits: roster(carol) },
      { id: "5", title: "The Record (Deluxe)", primaryCredits: roster(carol) },
    ].map((release) => ({ ...release, artistName: "Lead", mbid: null }));
    const groups = groupDuplicateEditions(releases);
    expect(groups).toHaveLength(2);
    expect(groups).toEqual(expect.arrayContaining([
      expect.objectContaining({ albumIds: expect.arrayContaining(["1", "2"]) }),
      expect.objectContaining({ albumIds: expect.arrayContaining(["4", "5"]) }),
    ]));
    expect(new Set(groups.map(({ groupKey }) => groupKey)).size).toBe(2);
  });

  it("prevents an uncredited release group from joining a solo album to a collaboration", () => {
    const lead = { artistName: "Lead", artistSpotifyId: "lead" };
    const bob = { artistName: "Bob", artistSpotifyId: "bob" };
    const editions = [
      { id: "1", artistName: null, primaryCredits: [] },
      { id: "2", artistName: lead.artistName, primaryCredits: [lead] },
      { id: "3", artistName: lead.artistName, primaryCredits: [lead, bob] },
    ].map((edition) => ({ ...edition, title: "The Record", mbid: "group" }));
    expect(groupDuplicateEditions(editions)).toMatchObject([{ albumIds: ["1", "2"] }]);
  });

  it("pairs co-primary homonyms by Spotify ID across equivalent rosters", () => {
    const first = { artistName: "Same Name", artistSpotifyId: "first" };
    const second = { artistName: "Same Name", artistSpotifyId: "second" };
    const third = { artistName: "Same Name", artistSpotifyId: "third" };
    expect(sameAlbumCredits([first, second], [second, first])).toBe(true);
    expect(sameAlbumCredits([first, second], [third, first])).toBe(false);
    const editions = [
      { id: "1", title: "The Record", primaryCredits: [first, second] },
      { id: "2", title: "The Record (Deluxe)", primaryCredits: [second, first] },
      { id: "3", title: "The Record (Remastered)", primaryCredits: [first, third] },
    ].map((edition) => ({ ...edition, artistName: first.artistName, mbid: "group" }));
    expect(groupDuplicateEditions(editions)).toMatchObject([{ albumIds: ["1", "2"] }]);
  });
});
