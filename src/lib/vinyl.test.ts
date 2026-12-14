import { createHash } from "node:crypto";

import { asc, eq, sql } from "drizzle-orm";
import sharp from "sharp";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { POST as publishAlbum } from "@/app/api/admin/albums/[id]/publish/route";
import { getDatabase } from "@/db";
import { adminSessions, albums, inProgressTracks, jobs, listenEvents, tracks } from "@/db/schema";
import { getDashboardData } from "@/lib/admin-dashboard";
import type { DiscogsReleaseDetail } from "@/lib/enrichment/discogs";
import { getPublicAlbum } from "@/lib/public-catalog";
import {
  applyVinylPressingToDraft,
  createVinylScanDraft,
  findExistingCatalogMatches,
  runVinylScanIdentification,
  startVinylTracking,
  updateVinylTrackProgress,
} from "@/lib/vinyl";
import { parseVinylPhotos, parseVinylScanState } from "@/lib/vinyl-scan-types";

const { cookieJar } = vi.hoisted(() => {
  const values = new Map<string, string>();
  return {
    cookieJar: {
      get: (name: string) => {
        const value = values.get(name);
        return value === undefined ? undefined : { name, value };
      },
      set: (name: string, value: string) => {
        if (value) values.set(name, value);
        else values.delete(name);
      },
      clear: () => values.clear(),
    },
  };
});

vi.mock("next/headers", () => ({ cookies: async () => cookieJar }));

const dbUrl = process.env.ALBUMLOG_TEST_VINYL_DATABASE_URL;

const sampleRelease: DiscogsReleaseDetail = {
  discogsId: "998877",
  masterId: "112233",
  title: "Wish You Were Here",
  artists: ["Pink Floyd"],
  releaseYear: 1975,
  originalReleaseYear: 1975,
  releaseDate: "1975-09-12",
  releaseType: "album",
  country: "UK",
  recordLabel: "Harvest",
  catno: "SHVL 814",
  formatSummary: "Vinyl, LP, Album",
  coverUrl: "https://img.discogs.example/wywh.jpg",
  genres: [
    { name: "Psychedelic Rock", weight: 1 },
    { name: "Rock", weight: 0.85 },
  ],
  tracks: [
    { position: "A1", discNumber: 1, trackNumber: 1, title: "Shine On You Crazy Diamond (Parts I-V)", durationMs: 812_000 },
    { position: "A2", discNumber: 1, trackNumber: 2, title: "Welcome to the Machine", durationMs: 450_000 },
    { position: "B1", discNumber: 1, trackNumber: 3, title: "Have a Cigar", durationMs: 308_000 },
    { position: "B2", discNumber: 1, trackNumber: 4, title: "Wish You Were Here", durationMs: 334_000 },
  ],
};

describe.skipIf(!dbUrl)("Vinyl tracking workflow", () => {
  let database: ReturnType<typeof getDatabase>;

  beforeEach(async () => {
    vi.stubEnv("DATABASE_URL", dbUrl);
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", "http://localhost:3000");
    vi.stubEnv("ADMIN_PASSWORD", "test-vinyl-password");
    database = getDatabase();
    await database.db.execute(
      sql`truncate albums, artists, genres, jobs, in_progress_tracks, listen_events, admin_sessions, app_settings cascade`,
    );
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (database) await database.pool.end();
  });

  it("creates a new vinyl-only album with Side A/B positions, queues jobs, tracks manual progress, and publishes as source=vinyl", async () => {
    const { db } = database;
    const started = await startVinylTracking(db, {
      discogsId: sampleRelease.discogsId,
      startMode: "in_progress",
      release: sampleRelease,
      downloadCover: async () => "wywh-cover.jpg",
    });

    expect(started.created).toBe(true);
    expect(started.album.status).toBe("in_progress");

    const storedTracks = await db.select().from(tracks)
      .where(eq(tracks.albumId, started.album.id))
      .orderBy(asc(tracks.discNumber), asc(tracks.trackNumber));
    expect(storedTracks.map((t) => [t.position, t.title])).toEqual([
      ["A1", "Shine On You Crazy Diamond (Parts I-V)"],
      ["A2", "Welcome to the Machine"],
      ["B1", "Have a Cigar"],
      ["B2", "Wish You Were Here"],
    ]);

    const queuedJobs = await db.select().from(jobs);
    expect(queuedJobs.map((j) => j.type).sort()).toEqual(["embed_audio", "enrich_album"]);

    // Mark Side A done (A1 + A2).
    const sideAIds = storedTracks.slice(0, 2).map((t) => t.id);
    const afterSideA = await updateVinylTrackProgress(db, started.album.id, {
      trackIds: sideAIds,
      completed: true,
    });
    expect(afterSideA.tracksPlayed).toBe(2);
    expect(afterSideA.totalTracks).toBe(4);
    expect(afterSideA.completionRatio).toBeCloseTo(0.5);

    const dashboard = await getDashboardData();
    expect(dashboard.inProgress).toHaveLength(1);
    expect(dashboard.inProgress[0].isVinyl).toBe(true);
    expect(dashboard.inProgress[0].tracks.map((t) => [t.position, t.completed])).toEqual([
      ["A1", true],
      ["A2", true],
      ["B1", false],
      ["B2", false],
    ]);

    // Uncheck A2 and verify progress drops to 1/4.
    const afterUncheck = await updateVinylTrackProgress(db, started.album.id, {
      trackIds: [storedTracks[1].id],
      completed: false,
    });
    expect(afterUncheck.tracksPlayed).toBe(1);

    // Publish via the admin publish route and confirm listen_events.source === "vinyl".
    const token = "a".repeat(64);
    cookieJar.clear();
    cookieJar.set("albumlog_admin_session", token);
    await db.insert(adminSessions).values({
      id: createHash("sha256").update(token).digest("hex"),
      expiresAt: new Date(Date.now() + 60_000),
    });
    const publishReq = new Request(`http://localhost:3000/api/admin/albums/${started.album.id}/publish`, {
      method: "POST",
      headers: {
        origin: "http://localhost:3000",
      },
    });
    const publishRes = await publishAlbum(publishReq, { params: Promise.resolve({ id: started.album.id }) });
    expect(publishRes.status).toBe(200);

    const events = await db.select().from(listenEvents).where(eq(listenEvents.albumId, started.album.id));
    expect(events).toHaveLength(1);
    expect(events[0].source).toBe("vinyl");
    expect(events[0].tracksPlayed).toBe(1);
    expect(await db.select().from(inProgressTracks)).toHaveLength(0);

    const publicDetail = await getPublicAlbum(started.album.slug, null);
    expect(publicDetail).not.toBeNull();
    expect(publicDetail?.vinylPressing).toMatchObject({
      discogsId: "998877",
      label: "Harvest",
      catno: "SHVL 814",
    });
    expect(publicDetail?.tracks.map((t) => t.position)).toEqual(["A1", "A2", "B1", "B2"]);
    expect(publicDetail?.listenEvents[0]?.source).toBe("vinyl");
  });

  it("detects existing catalog matches and logs a vinyl spin on an already-reviewed album without downgrading its status", async () => {
    const { db } = database;
    const first = await startVinylTracking(db, {
      discogsId: sampleRelease.discogsId,
      startMode: "pending_review",
      release: sampleRelease,
      downloadCover: async () => "wywh-1.jpg",
    });
    await db.update(albums).set({ status: "reviewed", rating: 96, discogsId: null }).where(eq(albums.id, first.album.id));
    await db.update(tracks).set({ position: null }).where(eq(tracks.albumId, first.album.id));

    // Match by normalized artist + base title (even with edition suffix).
    const matches = await findExistingCatalogMatches(db, [{
      key: "candidate-1",
      discogsId: "555555",
      title: "Wish You Were Here (2011 Remaster)",
      artists: ["Pink Floyd"],
    }]);
    const match = matches.get("candidate-1");
    expect(match?.id).toBe(first.album.id);
    expect(match?.matchReason).toBe("title_artist");

    // Spin existing reviewed album on vinyl -> stays reviewed, increments listenCount, attaches A1/B2 positions.
    const spin = await startVinylTracking(db, {
      discogsId: sampleRelease.discogsId,
      existingAlbumId: first.album.id,
      startMode: "in_progress",
      release: sampleRelease,
      downloadCover: async () => "wywh-2.jpg",
    });
    expect(spin.created).toBe(false);
    expect(spin.loggedSpin).toBe(true);
    expect(spin.album.status).toBe("reviewed");

    const [updatedAlbum] = await db.select().from(albums).where(eq(albums.id, first.album.id));
    expect(updatedAlbum.listenCount).toBe(2);
    expect(updatedAlbum.discogsId).toBe("998877");

    const updatedTracks = await db.select().from(tracks)
      .where(eq(tracks.albumId, first.album.id))
      .orderBy(asc(tracks.trackNumber));
    expect(updatedTracks.map((t) => t.position)).toEqual(["A1", "A2", "B1", "B2"]);

    const events = await db.select().from(listenEvents).where(eq(listenEvents.albumId, first.album.id));
    expect(events).toHaveLength(2);
    expect(events.every((e) => e.source === "vinyl")).toBe(true);
  });

  it("persists a vinyl sleeve scan draft, identifies candidates asynchronously, and applies a pressing in place", async () => {
    const { db } = database;
    const tinyPng = await sharp({
      create: { width: 64, height: 64, channels: 3, background: { r: 20, g: 30, b: 40 } },
    }).png().toBuffer();

    const storedPaths: string[] = [];
    const draft = await createVinylScanDraft(db, [tinyPng], async () => {
      const path = `scan-${storedPaths.length + 1}.jpg`;
      storedPaths.push(path);
      return { path, url: `/api/media/${path}` };
    });

    expect(draft.photoPaths).toEqual(["scan-1.jpg"]);
    expect(draft.album.status).toBe("in_progress");

    const [createdRow] = await db.select().from(albums).where(eq(albums.id, draft.album.id));
    expect(createdRow.hidden).toBe(true);
    expect(parseVinylScanState(createdRow.providerMeta)?.status).toBe("identifying");

    await runVinylScanIdentification(db, draft.album.id, draft.jpegBuffers, {
      identify: async () => ({
        artist: "Pink Floyd",
        title: "Wish You Were Here",
        barcode: null,
        catno: "SHVL 814",
        label: "Harvest",
        year: 1975,
        trackTitles: ["Have a Cigar"],
      }),
      findCandidates: async () => [{
        discogsId: "998877",
        title: "Wish You Were Here",
        artist: "Pink Floyd",
        fullTitle: "Pink Floyd - Wish You Were Here",
        year: 1975,
        country: "UK",
        label: "Harvest",
        catno: "SHVL 814",
        format: ["Vinyl", "LP"],
        coverUrl: "https://img.discogs.example/wywh.jpg",
        thumbUrl: "https://img.discogs.example/wywh.jpg",
      }],
    });

    const [readyRow] = await db.select().from(albums).where(eq(albums.id, draft.album.id));
    expect(readyRow.title).toBe("Pink Floyd — Wish You Were Here");
    const readyScan = parseVinylScanState(readyRow.providerMeta);
    expect(readyScan?.status).toBe("ready");
    expect(readyScan?.candidates).toHaveLength(1);

    const dashboard = await getDashboardData();
    expect(dashboard.inProgress[0]?.vinylScanStatus).toBe("ready");

    const applied = await applyVinylPressingToDraft(db, {
      draftAlbumId: draft.album.id,
      discogsId: sampleRelease.discogsId,
      startMode: "in_progress",
      release: sampleRelease,
      downloadCover: async () => "wywh-final.jpg",
    });

    expect(applied.mergedIntoExisting).toBe(false);
    expect(applied.album.id).toBe(draft.album.id);
    expect(applied.album.title).toBe("Wish You Were Here");
    expect(applied.album.slug).toBe("wish-you-were-here");

    const [finalRow] = await db.select().from(albums).where(eq(albums.id, draft.album.id));
    expect(finalRow.hidden).toBe(false);
    expect(parseVinylScanState(finalRow.providerMeta)).toBeNull();
    expect(parseVinylPhotos(finalRow.providerMeta)).toEqual(["scan-1.jpg"]);
    expect(finalRow.coverPath).toBe("wywh-final.jpg");
    const finalTracks = await db.select().from(tracks).where(eq(tracks.albumId, draft.album.id)).orderBy(asc(tracks.trackNumber));
    expect(finalTracks.map((t) => t.position)).toEqual(["A1", "A2", "B1", "B2"]);
  });

  it("merges a scan draft into an existing catalog album and deletes the temporary draft", async () => {
    const { db } = database;
    const existing = await startVinylTracking(db, {
      discogsId: sampleRelease.discogsId,
      startMode: "pending_review",
      release: sampleRelease,
      downloadCover: async () => "existing-cover.jpg",
    });

    const tinyPng = await sharp({
      create: { width: 32, height: 32, channels: 3, background: { r: 10, g: 10, b: 10 } },
    }).png().toBuffer();
    const draft = await createVinylScanDraft(db, [tinyPng], async () => ({
      path: "merge-scan.jpg",
      url: "/api/media/merge-scan.jpg",
    }));

    const merged = await applyVinylPressingToDraft(db, {
      draftAlbumId: draft.album.id,
      discogsId: sampleRelease.discogsId,
      existingAlbumId: existing.album.id,
      startMode: "in_progress",
      release: sampleRelease,
      downloadCover: async () => "unused.jpg",
    });

    expect(merged.mergedIntoExisting).toBe(true);
    expect(merged.album.id).toBe(existing.album.id);
    expect(await db.select().from(albums).where(eq(albums.id, draft.album.id))).toHaveLength(0);
    const [existingAfter] = await db.select().from(albums).where(eq(albums.id, existing.album.id));
    expect(parseVinylPhotos(existingAfter.providerMeta)).toEqual(["merge-scan.jpg"]);
  });
});
