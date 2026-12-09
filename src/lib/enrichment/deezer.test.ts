import { describe, expect, it } from "vitest";

import { matchDeezerTrackRanks } from "./deezer";

describe("matchDeezerTrackRanks", () => {
  it("matches exact, edition-stripped, and positional fallback tracks", () => {
    const albumTracks = [
      { id: "t1", title: "You", discNumber: 1, trackNumber: 1 },
      { id: "t2", title: "Creep (Remastered 2009)", discNumber: 1, trackNumber: 2 },
      { id: "t3", title: "Stop Whispering - Remastered", discNumber: 1, trackNumber: 3 },
      { id: "t4", title: "Unknown Bonus Track", discNumber: 1, trackNumber: 4 },
    ];
    const deezerTracks = [
      { title: "You", rank: 533_617, position: 1 },
      { title: "Creep", rank: 978_547, position: 2 },
      { title: "Stop Whispering", rank: 428_150, position: 3 },
      { title: "Thinking About You", rank: 521_352, position: 4 },
    ];

    const matched = matchDeezerTrackRanks(albumTracks, deezerTracks);
    expect(matched.get("t1")).toBe(533_617);
    expect(matched.get("t2")).toBe(978_547);
    expect(matched.get("t3")).toBe(428_150);
    expect(matched.get("t4")).toBe(521_352);
  });

  it("does not misalign positional fallback when track counts differ", () => {
    const albumTracks = [
      { id: "t1", title: "Creep", discNumber: 1, trackNumber: 1 },
      { id: "t2", title: "Unmatched Song", discNumber: 1, trackNumber: 2 },
    ];
    const deezerTracks = [
      { title: "You", rank: 533_617, position: 1 },
      { title: "Creep", rank: 978_547, position: 2 },
      { title: "Other", rank: 300_000, position: 3 },
    ];

    const matched = matchDeezerTrackRanks(albumTracks, deezerTracks);
    expect(matched.get("t1")).toBe(978_547);
    expect(matched.has("t2")).toBe(false);
  });
});
