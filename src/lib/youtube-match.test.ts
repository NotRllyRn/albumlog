import { describe, expect, it } from "vitest";

import { fuzzyMatchSegmentsToTracks } from "./youtube-match";

describe("fuzzyMatchSegmentsToTracks", () => {
  it("matches noisy YouTube playlist titles with artist prefixes, track numbers, and tags", () => {
    const tracks = [
      { id: "t1", discNumber: 1, trackNumber: 1, title: "Storm" },
      { id: "t2", discNumber: 1, trackNumber: 2, title: "Static" },
      { id: "t3", discNumber: 1, trackNumber: 3, title: "Sleep" },
      { id: "t4", discNumber: 1, trackNumber: 4, title: "Like Antennas to Heaven..." },
    ];
    const segments = [
      "GY!BE - 01 Storm (Complete version) [HD]",
      "Godspeed You Black Emperor - Static (Official Audio)",
      "03. Sleep (Lyrics)",
      "Antennas to Heaven (Full)",
    ];
    expect(fuzzyMatchSegmentsToTracks(segments, tracks)).toEqual({
      0: "t1",
      1: "t2",
      2: "t3",
      3: "t4",
    });
  });

  it("handles reordered YouTube playlists and leaves unrelated videos unassigned", () => {
    const tracks = [
      { id: "t1", discNumber: 1, trackNumber: 1, title: "Intro Track" },
      { id: "t2", discNumber: 1, trackNumber: 2, title: "Midnight Drive" },
    ];
    const segments = [
      "Artist - Midnight Drive (Official Music Video)",
      "Bonus Interview Behind The Scenes",
      "01 - Intro Track [Audio]",
    ];
    expect(fuzzyMatchSegmentsToTracks(segments, tracks)).toEqual({
      0: "t2",
      2: "t1",
    });
  });
});
