import { getDatabase } from "@/db";
import { queueMissingMetadataVectors, runCatalogJobs } from "@/lib/catalog-jobs";
import { notifyAlbumPendingReview } from "@/lib/discord";
import { runDailyArtistArtworkCheck } from "@/lib/enrichment/artist-artwork";
import { refreshCanonicalGenres } from "@/lib/enrichment/canonical-genres";
import { syncLikedTracks } from "@/lib/liked-tracks";
import { getAlbumGraphJson, refreshAlbumSimilarityGraph, similarityModes } from "@/lib/similarity";
import { getSpotifyClient, isSpotifyError, type SpotifyClient } from "@/lib/spotify";
import { pollSpotifyPlayback, runDailySpotifyLibrarySync, runManualSpotifyLibrarySync } from "@/lib/tracker";

const scheduler = globalThis as typeof globalThis & {
  albumlogSchedulerStarted?: boolean;
  albumlogSpotifyPoll?: ReturnType<typeof pollSpotifyPlayback>;
  albumlogSpotifySync?: ReturnType<typeof runManualSpotifyLibrarySync>;
  albumlogSpotifyLibraryQueue?: Promise<void>;
};

export function runSpotifyPoll() {
  if (!scheduler.albumlogSpotifyPoll) {
    scheduler.albumlogSpotifyPoll = pollSpotifyPlayback(getDatabase().db, getSpotifyClient(), notifyAlbumPendingReview)
      .finally(() => { scheduler.albumlogSpotifyPoll = undefined; });
  }
  return scheduler.albumlogSpotifyPoll;
}

// Keep library mutations out of the middle of an offset-based sync.
export function runWithSpotifyLibrary<T>(action: (spotify: SpotifyClient) => Promise<T>) {
  const run = (scheduler.albumlogSpotifyLibraryQueue ?? Promise.resolve()).then(() => action(getSpotifyClient()));
  scheduler.albumlogSpotifyLibraryQueue = run.then(() => {}, () => {});
  return run;
}

export function runSpotifyLibrarySync() {
  if (!scheduler.albumlogSpotifySync) {
    scheduler.albumlogSpotifySync = runWithSpotifyLibrary((spotify) => runManualSpotifyLibrarySync(getDatabase().db, spotify))
      .finally(() => { scheduler.albumlogSpotifySync = undefined; });
  }
  return scheduler.albumlogSpotifySync;
}

export function runSpotifyLikedTracksSync(options?: { forceFull?: boolean }) {
  return syncLikedTracks(getDatabase().db, getSpotifyClient(), options);
}

function startLoop(label: string, run: () => Promise<unknown>, interval: number) {
  async function tick() {
    const startedAt = Date.now();
    let nextRun = startedAt + interval;
    try {
      await run();
    } catch (error) {
      if (isSpotifyError(error) && error.retryAt) nextRun = Math.max(nextRun, error.retryAt);
      console.error(`${label} failed`, isSpotifyError(error) ? error.message : "Unexpected error");
    } finally {
      const wait = Math.max(0, Math.min(nextRun - Date.now(), 2_147_483_647));
      setTimeout(tick, wait).unref();
    }
  }
  setTimeout(tick, 0).unref();
}

export function startScheduler() {
  if (scheduler.albumlogSchedulerStarted) return;
  scheduler.albumlogSchedulerStarted = true;
  startLoop("Catalog jobs", () => runCatalogJobs(getDatabase().db), 15_000);
  startLoop("Similarity graph refresh", async () => {
    const { db } = getDatabase();
    await queueMissingMetadataVectors(db);
    await refreshAlbumSimilarityGraph(db);
    for (const mode of similarityModes) await getAlbumGraphJson(db, { mode });
  }, 60_000);
  startLoop("Artist artwork check", () => runDailyArtistArtworkCheck(getDatabase().db), 15 * 60_000);
  startLoop("MusicBrainz genre refresh", () => refreshCanonicalGenres(getDatabase().db), 60 * 60_000);
  if (process.env.SPOTIFY_POLLING_ENABLED === "true") {
    startLoop("Spotify playback poll", runSpotifyPoll, 30_000);
    startLoop("Spotify library sync", () => runWithSpotifyLibrary((spotify) =>
      runDailySpotifyLibrarySync(getDatabase().db, spotify)), 60 * 60_000);
    startLoop("Spotify liked tracks sync", runSpotifyLikedTracksSync, 15 * 60_000);
  }
}
