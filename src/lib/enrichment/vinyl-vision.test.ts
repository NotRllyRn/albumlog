import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  cleanDiscogsArtist,
  parseDiscogsDurationMs,
  parseDiscogsReleaseId,
  parseDiscogsTracklist,
  type DiscogsSearchCandidate,
} from "@/lib/enrichment/discogs";
import {
  buildChatCompletionsUrl,
  findVinylCandidatesForExtraction,
  identifyVinylFromImages,
  parseVisionJsonResponse,
  prepareVinylImages,
  scoreVinylCandidate,
  type VinylVisionExtraction,
} from "@/lib/enrichment/vinyl-vision";
import { formatTrackSlot, groupTracksForDisplay, parseVinylSide } from "@/lib/vinyl-sides";

describe("Discogs vinyl parsers & side grouping", () => {
  it("parses Discogs release IDs from URLs, bracket refs, and raw numbers", () => {
    expect(parseDiscogsReleaseId("https://www.discogs.com/release/249504-Rick-Astley-Never-Gonna-Give-You-Up")).toBe("249504");
    expect(parseDiscogsReleaseId("https://www.discogs.com/es/release/12345678")).toBe("12345678");
    expect(parseDiscogsReleaseId("[r987654]")).toBe("987654");
    expect(parseDiscogsReleaseId("424242")).toBe("424242");
    expect(parseDiscogsReleaseId("1975")).toBe("1975");
    expect(parseDiscogsReleaseId("Wish You Were Here")).toBeNull();
  });

  it("parses Discogs durations cleanly", () => {
    expect(parseDiscogsDurationMs("4:12")).toBe(252_000);
    expect(parseDiscogsDurationMs("1:02:15")).toBe(3_735_000);
    expect(parseDiscogsDurationMs("")).toBeNull();
    expect(parseDiscogsDurationMs("0:00")).toBeNull();
    expect(parseDiscogsDurationMs("not-a-duration")).toBeNull();
  });

  it("extracts vinyl side labels and groups 2xLP tracklists into Sides A/B/C/D", () => {
    expect(parseVinylSide("A1")).toBe("A");
    expect(parseVinylSide("B10")).toBe("B");
    expect(parseVinylSide("Side C2")).toBe("C");
    expect(parseVinylSide("AA1")).toBe("AA");
    expect(parseVinylSide("1")).toBeNull();
    expect(parseVinylSide("CD1")).toBeNull();

    const parsed = parseDiscogsTracklist([
      { type_: "heading", title: "Side A" },
      { type_: "track", position: "A1", title: "Shine On You Crazy Diamond", duration: "13:32" },
      { type_: "track", position: "A2", title: "Welcome to the Machine", duration: "7:30" },
      { type_: "track", position: "B1", title: "Have a Cigar", duration: "5:08" },
      { type_: "track", position: "C1", title: "Bonus Live Track", duration: "4:00" },
      {
        type_: "index",
        title: "Suite",
        sub_tracks: [
          { position: "D1", title: "Part I", duration: "2:10" },
          { position: "D2", title: "Part II", duration: "3:05" },
        ],
      },
    ]);

    expect(parsed).toEqual([
      { position: "A1", discNumber: 1, trackNumber: 1, title: "Shine On You Crazy Diamond", durationMs: 812_000 },
      { position: "A2", discNumber: 1, trackNumber: 2, title: "Welcome to the Machine", durationMs: 450_000 },
      { position: "B1", discNumber: 1, trackNumber: 3, title: "Have a Cigar", durationMs: 308_000 },
      { position: "C1", discNumber: 2, trackNumber: 1, title: "Bonus Live Track", durationMs: 240_000 },
      { position: "D1", discNumber: 2, trackNumber: 2, title: "Part I", durationMs: 130_000 },
      { position: "D2", discNumber: 2, trackNumber: 3, title: "Part II", durationMs: 185_000 },
    ]);

    const groups = groupTracksForDisplay(parsed);
    expect(groups.map((g) => [g.label, g.tracks.map(formatTrackSlot)])).toEqual([
      ["Side A", ["A1", "A2"]],
      ["Side B", ["B1"]],
      ["Side C", ["C1"]],
      ["Side D", ["D1", "D2"]],
    ]);
  });

  it("cleans Discogs artist disambiguation suffixes", () => {
    expect(cleanDiscogsArtist("Nirvana (2)")).toBe("Nirvana");
    expect(cleanDiscogsArtist("The Cure*")).toBe("The Cure");
  });
});

describe("CPA vinyl vision client", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("normalizes OpenAI-compatible chat completions URLs", () => {
    expect(buildChatCompletionsUrl("https://cpa.example.com")).toBe("https://cpa.example.com/v1/chat/completions");
    expect(buildChatCompletionsUrl("https://cpa.example.com/v1/")).toBe("https://cpa.example.com/v1/chat/completions");
    expect(buildChatCompletionsUrl("https://cpa.example.com/v1/chat/completions")).toBe("https://cpa.example.com/v1/chat/completions");
  });

  it("parses raw and markdown-fenced JSON responses", () => {
    const fenced = "```json\n{\"artist\":\"Pink Floyd\",\"title\":\"Wish You Were Here\",\"catno\":\"SHVL 814\",\"year\":\"1975\",\"trackTitles\":[\"Have a Cigar\"]}\n```";
    expect(parseVisionJsonResponse(fenced)).toEqual({
      artist: "Pink Floyd",
      title: "Wish You Were Here",
      barcode: null,
      catno: "SHVL 814",
      label: null,
      year: 1975,
      trackTitles: ["Have a Cigar"],
    });
  });

  it("resizes uploaded images via sharp and calls the configured OpenAI-compatible endpoint", async () => {
    vi.stubEnv("VINYL_VISION_BASE_URL", "https://cpa.test/v1");
    vi.stubEnv("VINYL_VISION_API_KEY", "test-key");
    vi.stubEnv("VINYL_VISION_MODEL", "gpt-6.2-sol");
    vi.stubEnv("VINYL_VISION_REASONING_EFFORT", "high");

    const tinyPng = await sharp({
      create: { width: 1600, height: 1200, channels: 3, background: { r: 30, g: 40, b: 50 } },
    }).png().toBuffer();

    const dataUrls = await prepareVinylImages([tinyPng]);
    expect(dataUrls).toHaveLength(1);
    expect(dataUrls[0].startsWith("data:image/jpeg;base64,")).toBe(true);
    const resizedMeta = await sharp(Buffer.from(dataUrls[0].split(",")[1], "base64")).metadata();
    expect(resizedMeta.width).toBe(1024);
    expect(resizedMeta.height).toBe(768);

    const mockFetch = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      choices: [{
        message: {
          content: JSON.stringify({
            artist: "Portishead",
            title: "Dummy",
            barcode: "042282852212",
            catno: "828 522-1",
            label: "Go! Beat",
            year: 1994,
            trackTitles: ["Mysterons", "Sour Times"],
          }),
        },
      }],
    }), { status: 200, headers: { "Content-Type": "application/json" } }));

    const result = await identifyVinylFromImages([tinyPng], mockFetch);
    expect(result.artist).toBe("Portishead");
    expect(result.barcode).toBe("042282852212");
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch.mock.calls[0][0]).toBe("https://cpa.test/v1/chat/completions");
    const sentBody = JSON.parse(String(mockFetch.mock.calls[0][1]?.body));
    expect(sentBody.model).toBe("gpt-6.2-sol");
    expect(sentBody.reasoning_effort).toBe("high");
    expect(sentBody.temperature).toBeUndefined();
  });

  it("ranks Discogs candidates preferring barcode and catno matches", async () => {
    const extracted: VinylVisionExtraction = {
      artist: "Portishead",
      title: "Dummy",
      barcode: "042282852212",
      catno: "828 522-1",
      label: "Go! Beat",
      year: 1994,
      trackTitles: ["Mysterons"],
    };
    const exactPressing: DiscogsSearchCandidate = {
      discogsId: "1001",
      title: "Dummy",
      artist: "Portishead",
      fullTitle: "Portishead - Dummy",
      year: 1994,
      country: "UK",
      label: "Go! Beat",
      catno: "828 522-1",
      format: ["Vinyl", "LP"],
      coverUrl: null,
      thumbUrl: null,
    };
    const repress: DiscogsSearchCandidate = {
      discogsId: "2002",
      title: "Dummy",
      artist: "Portishead",
      fullTitle: "Portishead - Dummy",
      year: 2014,
      country: "Europe",
      label: "UMC",
      catno: "00602537",
      format: ["Vinyl", "LP", "Reissue"],
      coverUrl: null,
      thumbUrl: null,
    };

    const searchFn = vi.fn(async (params: { barcode?: string; catno?: string }) => {
      if (params.barcode) return [exactPressing];
      if (params.catno) return [exactPressing];
      return [repress, exactPressing];
    });

    const ranked = await findVinylCandidatesForExtraction(extracted, searchFn);
    expect(ranked.map((r) => r.discogsId)).toEqual(["1001", "2002"]);
    expect(
      scoreVinylCandidate(exactPressing, extracted, new Set(["barcode"])),
    ).toBeGreaterThan(
      scoreVinylCandidate(repress, extracted, new Set(["artist_title"])),
    );
  });
});
