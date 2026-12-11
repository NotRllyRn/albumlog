import { afterEach, expect, it, vi } from "vitest";

import { register } from "@/instrumentation";

import { queueMissingMetadataVectors, runCatalogJobs } from "./catalog-jobs";
import { runDailyArtistArtworkCheck } from "./enrichment/artist-artwork";
import { refreshCanonicalGenres } from "./enrichment/canonical-genres";
import { getAlbumGraphJson, refreshAlbumSimilarityGraph } from "./similarity";
import { nextSpotifyPollIntervalMs } from "./scheduler";
import { pollSpotifyPlayback, runDailySpotifyLibrarySync, runManualSpotifyLibrarySync } from "./tracker";

vi.mock("@/db", () => ({ getDatabase: () => ({ db: {} }) }));
vi.mock("./catalog-jobs", () => ({ queueMissingMetadataVectors: vi.fn(), runCatalogJobs: vi.fn() }));
vi.mock("./enrichment/artist-artwork", () => ({ runDailyArtistArtworkCheck: vi.fn() }));
vi.mock("./enrichment/canonical-genres", () => ({ refreshCanonicalGenres: vi.fn() }));
vi.mock("./similarity", () => ({
  refreshAlbumSimilarityGraph: vi.fn(), getAlbumGraphJson: vi.fn(), similarityModes: ["hybrid"],
}));
vi.mock("./tracker", () => ({
  pollSpotifyPlayback: vi.fn().mockResolvedValue({}),
  runDailySpotifyLibrarySync: vi.fn().mockResolvedValue(undefined),
  runManualSpotifyLibrarySync: vi.fn(),
}));

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  Reflect.deleteProperty(globalThis, "albumlogSchedulerStarted");
  vi.unstubAllEnvs();
});

it("runs catalog maintenance even when playback polling is disabled", async () => {
  vi.useFakeTimers();
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  vi.stubEnv("NEXT_PHASE", undefined);
  vi.stubEnv("DATABASE_URL", "postgresql://unused");
  vi.stubEnv("SPOTIFY_POLLING_ENABLED", "false");

  await register();
  await vi.advanceTimersByTimeAsync(1);
  expect(runCatalogJobs).toHaveBeenCalledTimes(1);
  expect(runDailyArtistArtworkCheck).toHaveBeenCalledTimes(1);
  expect(refreshCanonicalGenres).toHaveBeenCalledExactlyOnceWith({});
  expect(queueMissingMetadataVectors).toHaveBeenCalledExactlyOnceWith({});
  expect(refreshAlbumSimilarityGraph).toHaveBeenCalledTimes(1);
  expect(getAlbumGraphJson).toHaveBeenCalledExactlyOnceWith({}, { mode: "hybrid" });
  expect(pollSpotifyPlayback).not.toHaveBeenCalled();
  expect(runDailySpotifyLibrarySync).not.toHaveBeenCalled();
});

it("checks Spotify library sync at startup and hourly", async () => {
  vi.useFakeTimers();
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  vi.stubEnv("NEXT_PHASE", undefined);
  vi.stubEnv("DATABASE_URL", "postgresql://unused");
  vi.stubEnv("SPOTIFY_POLLING_ENABLED", "true");

  await register();
  await vi.advanceTimersByTimeAsync(1);
  expect(runDailySpotifyLibrarySync).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(60 * 60_000 - 2);
  expect(runDailySpotifyLibrarySync).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(runDailySpotifyLibrarySync).toHaveBeenCalledTimes(2);
  expect(runManualSpotifyLibrarySync).not.toHaveBeenCalled();
});

it("computes adaptive Spotify poll intervals from playback state and remaining time", () => {
  expect(nextSpotifyPollIntervalMs({ isPlaying: false, remainingMs: null })).toBe(30_000);
  expect(nextSpotifyPollIntervalMs({ isPlaying: true, remainingMs: 120_000 })).toBe(10_000);
  expect(nextSpotifyPollIntervalMs({ isPlaying: true, remainingMs: 4_000 })).toBe(5_500);
  expect(nextSpotifyPollIntervalMs({ isPlaying: true, remainingMs: 200 })).toBe(2_500);
  expect(nextSpotifyPollIntervalMs({ isPlaying: true, remainingMs: null })).toBe(10_000);
});
