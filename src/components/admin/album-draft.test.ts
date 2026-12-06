import { describe, expect, it } from "vitest";

import { albumPatch, emptyAlbum, toAlbumDraft } from "./album-draft";

describe("album link drafts", () => {
  const saved = {
    ...emptyAlbum,
    artists: [
      { id: "artist-1", name: "Same name", role: "primary" },
      { id: "artist-2", name: "Same name", role: "guest" },
    ],
    genres: [
      { id: "genre-1", name: "Same name", weight: 1 },
      { id: "genre-2", name: "Same name", weight: 0.5 },
    ],
  };

  it("retains both same-name links by ID when adding new names", () => {
    const draft = toAlbumDraft(saved);
    expect(albumPatch(saved, draft, false)).toEqual({});

    draft.artists.push({ name: " New artist ", key: "new-1" });
    draft.genres.push({ name: " New genre ", key: "new-2" });
    expect(albumPatch(saved, draft, false)).toMatchObject({
      artists: [{ id: "artist-1" }, { id: "artist-2" }, { name: "New artist" }],
      genres: [{ id: "genre-1" }, { id: "genre-2" }, { name: "New genre" }],
    });
  });

  it("removes and reorders same-name links by identity", () => {
    const draft = toAlbumDraft(saved);
    draft.artists.reverse();
    draft.genres.shift();
    expect(albumPatch(saved, draft, false)).toMatchObject({
      artists: [{ id: "artist-2" }, { id: "artist-1" }],
      genres: [{ id: "genre-2" }],
    });
  });
});
