import { describe, expect, it } from "vitest";

import { groupDuplicateEditions, normalizeBaseAlbumTitle } from "./album-duplicates";

describe("edition title matching", () => {
  it.each([
    " (Deluxe)", " (Deluxe Edition)", " (Super Deluxe)", " (Expanded Edition)", " (Remastered)",
    " (2023 Remaster)", " (25th Anniversary Edition)", " (Bonus Track Version)", " (Complete)",
    " [Deluxe]", " - Remastered", "—Remastered", " +", " (Deluxe) [2011 Remastered] +",
  ])("strips %s", (suffix) => {
    expect(normalizeBaseAlbumTitle("  The   Record" + suffix)).toBe("the record");
  });

  it("preserves named editions and meaningful punctuation when stripping would change the base title", () => {
    for (const [input, expected] of [
      ["(Deluxe)", "(deluxe)"], ["+", "+"], ["C++", "c++"], ["Remastered", "remastered"],
      ["A Record (Live)", "a record (live)"], ["A Record (Deluxe Dreams)", "a record (deluxe dreams)"],
      ["Night - Day", "night - day"],
    ]) expect(normalizeBaseAlbumTitle(input)).toBe(expected);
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
});
