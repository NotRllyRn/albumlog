import { describe, expect, it } from "vitest";

import type { RecapData } from "@/components/public/types";
import { buildIntroBeats, buildRecapBeats } from "./recap-beats";
import {
  albumAudio,
  createDistinctAudioPicker,
  dedupeAlbums,
  nextResumeIndex,
  recapWindowLabel,
  rpm45Ratio,
  wholeHours,
  wholeHoursNumber,
  wholeHoursUnit,
} from "./recap-model";

type TestAlbumOverrides = Partial<Omit<RecapData["backdropCovers"][number], "previewUrl" | "previewTrackTitle">> & {
  previewUrl?: string | null;
  previewTrackTitle?: string | null;
};

function makeAlbum(id: string, overrides: TestAlbumOverrides = {}): RecapData["backdropCovers"][number] {
  const { previewUrl, previewTrackTitle, ...rest } = overrides;
  const preview = previewUrl === null
    ? { previewUrl: null, previewTrackTitle: null, previewCandidates: [] }
    : {
        previewUrl: previewUrl ?? `https://example.test/${id}.mp3`,
        previewTrackTitle: previewTrackTitle ?? `Track ${id}`,
        previewCandidates: [{ url: previewUrl ?? `https://example.test/${id}.mp3`, title: previewTrackTitle ?? `Track ${id}` }],
      };
  return {
    id,
    slug: `album-${id}`,
    title: `Album ${id}`,
    sortTitle: null,
    status: "reviewed",
    rating: 88,
    favorite: false,
    releaseType: "album",
    releaseDate: "2024-03-01",
    releaseYear: 2024,
    explicit: false,
    unreleased: false,
    totalTracks: 10,
    coverPath: null,
    coverUrl: null,
    spotifyId: null,
    spotifyUrl: null,
    lastfmUrl: null,
    lastfmListeners: null,
    lastfmPlaycount: null,
    deezerFans: null,
    firstListenedAt: "2025-02-10T00:00:00.000Z",
    lastListenedAt: "2025-02-20T00:00:00.000Z",
    listenCount: 2,
    lengthMs: 2_400_000,
    artists: [{ id: `artist-${id}`, slug: `artist-${id}`, name: `Artist ${id}`, role: "primary", imageUrl: null, imagePath: null }],
    genres: [{ id: "g1", slug: "shoegaze", name: "Shoegaze", colorToken: null, weight: 1 }],
    ...rest,
    ...preview,
  };
}

function makeRecapData(overrides: Partial<RecapData> = {}): RecapData {
  const a1 = makeAlbum("1", { rating: 94, favorite: true });
  const a2 = makeAlbum("2", { rating: 91 });
  const a3 = makeAlbum("3", { rating: 86, previewUrl: null, previewTrackTitle: null });
  const a4 = makeAlbum("4", { rating: 89 });
  const a5 = makeAlbum("5", { rating: 85 });
  const a6 = makeAlbum("6", { rating: 84 });
  const a7 = makeAlbum("7", { rating: 82 });
  return {
    since: "2025-02-01T00:00:00.000Z",
    asOf: "2025-02-20T00:00:00.000Z",
    daysSince: 28,
    hasNewActivity: true,
    newAlbums: [a1, a2, a3, a4],
    newListenCount: 9,
    windowHours: 14.4,
    windowAlbumCount: 7,
    topGenre: { id: "g1", slug: "shoegaze", name: "Shoegaze", colorToken: null, listenCount: 6, albumCount: 4 },
    topArtist: { id: "artist-1", slug: "artist-1", name: "Artist 1", imageUrl: null, imagePath: null, listenCount: 4, albumCount: 2 },
    mostSpunAlbum: { ...a2, playCount: 3 },
    sonicBridge: { from: a1, to: a4, score: 0.92, mode: "hybrid" },
    backdropCovers: [a1, a2, a3, a4, a5, a6, a7],
    archiveSummary: {
      totalAlbums: 412,
      totalArtists: 215,
      totalHours: 318.2,
      topGenres: [
        { id: "g1", slug: "shoegaze", name: "Shoegaze", colorToken: null, albumCount: 54 },
        { id: "g2", slug: "ambient", name: "Ambient", colorToken: null, albumCount: 39 },
      ],
      favoriteAlbums: [a1, a2, a5],
    },
    ...overrides,
  };
}

describe("recap model & beat builders", () => {
  it("rounds whole hours and protects <0.5h from rendering as 0 hours", () => {
    expect(wholeHours(318.2)).toBe("318 hours");
    expect(wholeHours(1)).toBe("1 hour");
    expect(wholeHours(0.4)).toBe("0.4 hours");
    expect(wholeHoursNumber(0.3)).toBe("0.3");
    expect(wholeHoursUnit(0.3)).toBe("hours");
    expect(wholeHoursNumber(1)).toBe("1");
    expect(wholeHoursUnit(1)).toBe("hour");
    expect(wholeHours(0)).toBe("0 hours");
  });

  it("formats recap window labels for replay vs returning visits", () => {
    const data = makeRecapData();
    expect(recapWindowLabel(data, true)).toBe("Last 30 days");
    expect(recapWindowLabel(data, false)).toBe("Since Feb 1, 2025");
  });

  it("dedupes albums up to 48 and extracts preview audio cleanly", () => {
    const a1 = makeAlbum("1");
    const a2 = makeAlbum("2", { previewUrl: null });
    expect(dedupeAlbums([[a1, null], [a1, a2]], 4).map((a) => a.id)).toEqual(["1", "2"]);
    expect(albumAudio(a1)).toMatchObject({ url: "https://example.test/1.mp3", trackTitle: "Track 1", artistName: "Artist 1" });
    expect(albumAudio(a2)).toBeNull();
  });

  it("picks distinct playable tracks across all 5 tour beats and matches focal chapter visuals", () => {
    const data = makeRecapData();
    const beats = buildIntroBeats(data);
    expect(beats.map((b) => b.key)).toEqual([
      "tour-scale",
      "tour-crate",
      "tour-turntable",
      "tour-bridge",
      "tour-finale",
    ]);
    expect(beats.map((b) => b.label)).toEqual([
      "The archive",
      "The crate",
      "On the deck",
      "Sound graph",
      "Finale",
    ]);
    expect(beats.at(-1)?.interactive).toBe(true);

    // Beat 2 (Turntable) MUST play its own displayed hero album's preview.
    const turntable = beats.find((b) => b.key === "tour-turntable");
    expect(turntable?.audio?.albumSlug).toBe(turntable?.heroAlbum?.slug);

    // Beat 1 (Crate) MUST match its initially selected row's album.
    const crate = beats.find((b) => b.key === "tour-crate");
    expect(crate?.audio?.albumSlug).toBe(crate?.heroAlbum?.slug);
    expect(crate?.initialCrateIndex).toBeGreaterThanOrEqual(0);

    // Beat 3 (Bridge) plays bridge.from or bridge.to.
    const bridgeBeat = beats.find((b) => b.key === "tour-bridge");
    expect([data.sonicBridge?.from.slug, data.sonicBridge?.to.slug]).toContain(bridgeBeat?.audio?.albumSlug);

    const audioUrls = beats.map((b) => b.audio?.url).filter(Boolean);
    expect(audioUrls).toHaveLength(5);
    expect(new Set(audioUrls).size).toBe(5);
  });

  it("falls back gracefully in distinct audio picker when fewer playable tracks exist than beats", () => {
    const a1 = makeAlbum("1");
    const a2 = makeAlbum("2");
    const pick = createDistinctAudioPicker([a1, a2]);
    const picked = [pick([a1], 0), pick([a1], 1), pick([a1], 2)];
    expect(picked[0]?.url).toBe("https://example.test/1.mp3");
    expect(picked[1]?.url).toBe("https://example.test/2.mp3");
    expect(picked[2]?.url).toBe("https://example.test/1.mp3");
  });

  it("builds returning/30-day recap beats with turntable always included and distinct audio", () => {
    const data = makeRecapData();
    const beats = buildRecapBeats(data, true);
    expect(beats.map((b) => b.key)).toEqual([
      "recap-scale",
      "recap-first-spins",
      "recap-repeat",
      "recap-thread",
      "recap-peak",
      "recap-finale",
    ]);
    expect(beats.at(-1)?.interactive).toBe(true);
    expect(beats.at(-1)?.rackAudio?.length).toBeGreaterThan(0);

    // Turntable beats always match their displayed hero album's preview.
    const repeatBeat = beats.find((b) => b.key === "recap-repeat");
    const peakBeat = beats.find((b) => b.key === "recap-peak");
    const firstSpinsBeat = beats.find((b) => b.key === "recap-first-spins");
    expect(repeatBeat?.audio?.albumSlug).toBe(repeatBeat?.heroAlbum?.slug);
    expect(peakBeat?.audio?.albumSlug).toBe(peakBeat?.heroAlbum?.slug);
    expect(firstSpinsBeat?.audio?.albumSlug).toBe(firstSpinsBeat?.heroAlbum?.slug);

    // Every beat gets a distinct playable URL when 6 playable albums exist.
    const urls = beats.map((b) => b.audio?.url).filter(Boolean);
    expect(urls).toHaveLength(6);
    expect(new Set(urls).size).toBe(6);

    // When peakAlbum matches mostSpunAlbum, omit duplicate turntable chapter.
    const samePeak = makeRecapData({ mostSpunAlbum: { ...data.newAlbums[0], playCount: 4 } });
    expect(buildRecapBeats(samePeak, false).map((b) => b.key)).not.toContain("recap-peak");

    // When mostSpun has playCount === 1 (no On Repeat), Turntable still appears as The Peak at Beat 2.
    const noRepeat = makeRecapData({ mostSpunAlbum: { ...data.newAlbums[1], playCount: 1 } });
    const noRepeatBeats = buildRecapBeats(noRepeat, true);
    expect(noRepeatBeats.map((b) => b.key)).toEqual([
      "recap-scale",
      "recap-first-spins",
      "recap-peak",
      "recap-thread",
      "recap-finale",
    ]);
    expect(noRepeatBeats[2]?.audio?.albumSlug).toBe(noRepeatBeats[2]?.heroAlbum?.slug);
    expect([noRepeat.sonicBridge?.from.slug, noRepeat.sonicBridge?.to.slug]).toContain(noRepeatBeats[3]?.audio?.albumSlug);
    expect(rpm45Ratio).toBeCloseTo(1.35, 5);
  });

  it("resumes at exact chapter for mid-recap clicks and exits to dashboard on Finale", () => {
    expect(nextResumeIndex(0, 5, false)).toBe(0);
    expect(nextResumeIndex(1, 5, false)).toBe(1);
    expect(nextResumeIndex(2, 5, false)).toBe(2);
    expect(nextResumeIndex(3, 5, false)).toBe(3);
    // Last beat (Finale) returns null so closing the album modal lands on the main dashboard.
    expect(nextResumeIndex(4, 5, false)).toBeNull();
    expect(nextResumeIndex(4, 5, true)).toBeNull();
    // Any explicitly interactive finale beat returns null.
    expect(nextResumeIndex(2, 5, true)).toBeNull();
    expect(nextResumeIndex(0, 0, false)).toBeNull();
  });
});
