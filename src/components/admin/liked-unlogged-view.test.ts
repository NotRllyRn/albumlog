import { describe, expect, it } from "vitest";

import { likedAnchorView, matchesFilter } from "./liked-unlogged-view";

describe("Liked unlogged anchors", () => {
  const single = { spotifyId: "single", albumType: "single" as const, inCatalogAlbum: null, catalogConflict: false, likedTracks: [], potentialDuplicates: [] };
  const report = {
    items: [single, { ...single, spotifyId: "album", albumType: "album" as const }],
    dismissed: [{ ...single, spotifyId: "dismissed" }],
  };

  it("reveals an anchored single hidden by the default album filter", () => {
    const item = report.items[0];
    expect(matchesFilter(item, "albums")).toBe(false);
    const view = likedAnchorView(report, "#liked-single");
    expect(view).toEqual({ tab: "items", filter: "all", anchorId: "liked-single", missingAnchor: false });
    expect(report[view.tab].filter((row) => matchesFilter(row, view.filter))).toContain(item);
  });

  it("reveals a dismissed release and preserves the default filter for visible albums", () => {
    expect(likedAnchorView(report, "#liked-dismissed")).toMatchObject({ tab: "dismissed", filter: "all", missingAnchor: false });
    expect(likedAnchorView(report, "#liked-album")).toMatchObject({ tab: "items", filter: "albums", missingAnchor: false });
  });

  it("flags a stale liked-release anchor without treating other hashes as stale", () => {
    expect(likedAnchorView(report, "#liked-missing")).toEqual({ tab: "items", filter: "albums", anchorId: null, missingAnchor: true });
    expect(likedAnchorView(report, "#other")).toMatchObject({ missingAnchor: false });
  });
});
