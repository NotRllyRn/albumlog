import { describe, expect, it } from "vitest";

import { applyProviderUpdate, editorOwnedFields, mergeManualLocks } from "./field-locks";

describe("manual locks", () => {
  it("locks edited provider fields and preserves existing locks", () => {
    const existing = { genres: true };
    expect(mergeManualLocks(existing, ["title", "image", "rating", "highlight"])).toEqual({
      genres: true, title: true, image: true,
    });
    expect(existing).toEqual({ genres: true });
  });

  it("gives explicit toggles precedence and supports bulk unlock", () => {
    expect(mergeManualLocks({ mbid: true }, ["name"], { name: false, image: true, mbid: false })).toEqual({ image: true });
    expect(mergeManualLocks({ title: true, cover: true }, ["genres"], { unlockAll: true })).toEqual({});
    expect(mergeManualLocks({ title: true }, ["genres"], { unlockAll: true, genres: true })).toEqual({ genres: true });
    expect(mergeManualLocks({ cover: true }, [], { coverPath: false })).toEqual({});
    expect(mergeManualLocks({ coverUrl: true }, [], { coverUrl: false, coverPath: true }))
      .toEqual({ coverUrl: true, coverPath: true });
  });

  it.each(["coverUrl", "coverPath"])("locks both cover fields when editing %s", (field) => {
    expect(mergeManualLocks({}, [field])).toEqual({ coverUrl: true, coverPath: true });
  });
});

describe("provider updates", () => {
  it("updates only supported fields and skips locked album fields", () => {
    const existing = {
      title: "Manual title", releaseYear: 2001, coverUrl: "original URL", coverPath: "original.jpg",
      genres: ["Electronic"], rating: 8, favorite: true, notes: "notes", reviewBody: "**review**",
      unreleased: true, hidden: true, slug: "manual-title",
    };
    const incoming = {
      title: "Provider title", genres: ["Jazz"], releaseYear: 2002, coverUrl: "new URL", coverPath: "new.jpg",
      rating: 0, favorite: false, notes: null, reviewBody: "replacement", unreleased: false, hidden: false,
      slug: "provider-title", image: "artist.jpg", spotifyUrl: undefined,
    };

    const result = applyProviderUpdate(existing, incoming, { title: true, cover: true });
    expect(result).toEqual({
      updated: { ...existing, releaseYear: 2002, genres: ["Jazz"] },
      appliedFields: ["releaseYear", "genres"],
      skippedLockedFields: ["title", "coverUrl", "coverPath"],
    });
    expect(editorOwnedFields).toEqual(["rating", "favorite", "notes", "reviewBody", "unreleased", "hidden", "highlight"]);
    expect(existing.releaseYear).toBe(2001);
  });

  it("updates unlocked nullable artist fields and protects the image lock", () => {
    const existing = { name: "Artist", imageUrl: "https://example.test/old.jpg", imagePath: "portrait.jpg", mbid: "old" };
    const incoming = { name: "New artist", imageUrl: null, imagePath: "new.png", mbid: null };
    expect(applyProviderUpdate(existing, incoming, { image: true }))
      .toEqual({
        updated: { ...existing, name: "New artist", mbid: null },
        appliedFields: ["name", "mbid"],
        skippedLockedFields: ["imageUrl", "imagePath"],
      });
    expect(applyProviderUpdate(existing, incoming, {}).updated).toEqual(incoming);
  });

  it.each(["coverUrl", "coverPath"])("skips the whole cover for an existing %s lock", (field) => {
    const existing = { title: "Album", coverUrl: "https://example.test/custom.jpg", coverPath: null };
    const result = applyProviderUpdate(existing, { coverUrl: null, coverPath: "provider.jpg" }, { [field]: true });
    expect(result.updated).toEqual(existing);
    expect(result.skippedLockedFields).toEqual(["coverUrl", "coverPath"]);
  });

  it("preserves highlight choices through reordered provider tracks and ignores incoming highlights", () => {
    const existing = {
      title: "Album",
      tracks: [
        { id: "local-1", spotifyId: "spotify-1", trackNumber: 1, title: "One", highlight: true },
        { id: "local-2", spotifyId: "spotify-2", trackNumber: 2, title: "Two", highlight: false },
      ],
    };
    const incoming = {
      tracks: [
        { spotifyId: "spotify-2", trackNumber: 1, title: "Two remastered", highlight: true },
        { spotifyId: "spotify-1", trackNumber: 2, title: "One remastered", highlight: false },
        { spotifyId: "spotify-3", trackNumber: 3, title: "Three", highlight: true },
      ],
    };
    const { updated, appliedFields } = applyProviderUpdate(existing, incoming, {});
    expect(appliedFields).toEqual(["tracks"]);
    expect(updated.tracks).toEqual([
      { ...incoming.tracks[0], id: "local-2", highlight: false },
      { ...incoming.tracks[1], id: "local-1", highlight: true },
      { ...incoming.tracks[2], highlight: false },
    ]);
    expect(existing.tracks[0].highlight).toBe(true);
    expect(incoming.tracks[0].highlight).toBe(true);

    const locked = applyProviderUpdate(existing, incoming, { tracks: true });
    expect(locked.updated.tracks).toBe(existing.tracks);
    expect(locked.skippedLockedFields).toEqual(["tracks"]);
  });

  it("leaves the tracklist intact if a provider would drop a highlighted track", () => {
    const existing = {
      title: "Album", tracks: [{ discNumber: 1, trackNumber: 1, title: "Favorite", highlight: true }],
    };
    const result = applyProviderUpdate(existing, {
      tracks: [{ discNumber: 1, trackNumber: 1, title: "Different track", highlight: true }],
      releaseYear: 2020,
    }, {});

    expect(result.updated.tracks).toBe(existing.tracks);
    expect(result.appliedFields).toEqual(["releaseYear"]);
  });

  it("matches tracks without provider IDs when identity is unambiguous", () => {
    const existing = {
      tracks: [{ id: "local", discNumber: 1, trackNumber: 1, title: "Favorite", highlight: true }],
    };
    const incoming = { tracks: [{ discNumber: 1, trackNumber: 2, title: "Favorite", spotifyId: "spotify-new" }] };
    expect(applyProviderUpdate(existing, incoming, {}).updated.tracks)
      .toEqual([{ ...incoming.tracks[0], id: "local", highlight: true }]);
  });

  it.each([1, 2])("does not transfer a highlight to a conflicting Spotify ID at track %i", (trackNumber) => {
    const existing = {
      tracks: [{ id: "local", spotifyId: "spotify-old", discNumber: 1, trackNumber: 1, title: "One", highlight: true }],
    };
    const incoming = {
      tracks: [{ spotifyId: "spotify-new", discNumber: 1, trackNumber, title: "One" }],
    };
    expect(applyProviderUpdate(existing, incoming, {}).updated.tracks).toBe(existing.tracks);
  });

  it.each([2, 3])("leaves the tracklist intact when two incoming tracks match at track %i", (trackNumber) => {
    const existing = {
      tracks: [{ id: "local", discNumber: 1, trackNumber: 2, title: "One", highlight: true }],
    };
    const incoming = {
      tracks: [
        { spotifyId: "spotify-first", discNumber: 1, trackNumber, title: "One" },
        { spotifyId: "spotify-second", discNumber: 1, trackNumber, title: "One" },
      ],
    };
    expect(applyProviderUpdate(existing, incoming, {}).updated.tracks).toBe(existing.tracks);
  });

  it("leaves the tracklist intact when one incoming track matches two existing tracks", () => {
    const existing = {
      tracks: [
        { title: "One", discNumber: 1, trackNumber: 1, highlight: true },
        { title: "One", discNumber: 1, trackNumber: 2, highlight: false },
      ],
    };
    const incoming = { tracks: [{ title: "One", discNumber: 1, trackNumber: 3 }] };
    expect(applyProviderUpdate(existing, incoming, {}).updated.tracks).toBe(existing.tracks);
  });
});
