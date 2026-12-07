import { randomUUID } from "node:crypto";

import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GET as albumDetail } from "@/app/api/albums/[slug]/route";
import { GET as queue } from "@/app/api/listen-to/route";
import { getDatabase } from "@/db";
import { albumArtists, albumGenres, albums, appSettings, artists, genres, inProgressTracks, jobs, likes, listItems, lists, listenEvents, tracks } from "@/db/schema";
import type { DuplicateReview } from "@/lib/admin-duplicates";
import { ignoredDuplicateGroupsKey } from "@/lib/duplicate-editions";
import { likedAlbumsCacheKey } from "@/lib/liked-tracks";
import { ignoredLibrarySpotifyIdsKey } from "@/lib/spotify-catalog";
import { aliasedTrackPrefix } from "@/lib/spotify-progress";

import { GET, POST } from "./route";

const admin = vi.hoisted(() => ({ signedIn: false }));
vi.mock("@/lib/auth", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/auth")>();
  return { ...real, requireAdminApi: async () => admin.signedIn ? null : real.adminJson({ error: "Unauthorized" }, 401) };
});

const origin = "http://albumlog.test";
const path = origin + "/api/admin/duplicates";
const dbUrl = process.env.ALBUMLOG_TEST_DUPLICATES_DATABASE_URL;
const read = () => GET(new Request(path));
const post = (body: unknown, headers?: HeadersInit) => POST(new Request(path, {
  method: "POST", headers: { Origin: origin, "Content-Type": "application/json", ...headers },
  body: JSON.stringify(body),
}));
const getQueue = async () => (await queue(new Request(origin + "/api/listen-to"))).json();

beforeEach(() => {
  admin.signedIn = false;
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", origin);
});
afterEach(() => vi.unstubAllEnvs());

describe("duplicate routes", () => {
  it("requires authentication and same-origin JSON for mutations", async () => {
    expect((await read()).status).toBe(401);
    expect((await post({})).status).toBe(401);
    admin.signedIn = true;
    expect((await post({}, { Origin: "https://elsewhere.test" })).status).toBe(403);
    expect((await post({}, { "Content-Type": "text/plain" })).status).toBe(415);
  });

  it("rejects empty, malformed, repeated, and overlapping IDs", async () => {
    admin.signedIn = true;
    const id = randomUUID();
    for (const body of [
      { action: "merge", targetId: id, sourceIds: [id.toUpperCase()] },
      { action: "merge", targetId: id, sourceIds: [] },
      { action: "merge", targetId: id, sourceIds: ["bad"] },
      { action: "delete", albumIds: [] },
      { action: "delete", albumIds: [id, id] },
      { action: "ignore", groupKey: "a", albumIds: [id] },
      { action: "unignore", groupKey: "" },
    ]) expect((await post(body)).status).toBe(400);
  });
});

// Dedicated, migrated PostgreSQL database. These tests reset the catalog.
describe.skipIf(!dbUrl)("duplicate review with PostgreSQL", () => {
  let db: ReturnType<typeof getDatabase>["db"];

  beforeEach(async () => {
    admin.signedIn = true;
    vi.stubEnv("DATABASE_URL", dbUrl);
    db = getDatabase().db;
    await db.execute(sql`truncate albums, artists, genres, lists, jobs, app_settings cascade`);
  });

  afterAll(async () => {
    vi.stubEnv("DATABASE_URL", dbUrl);
    await getDatabase().pool.end();
    vi.unstubAllEnvs();
  });

  async function seed() {
    const mbid = randomUUID();
    const earlier = new Date("2020-01-01T12:00:00Z");
    const later = new Date("2026-01-01T15:00:00Z");
    const [standard, deluxe, remaster, unrelated] = await db.insert(albums).values([
      {
        slug: "the-record", title: "The Record", status: "reviewed", mbid, rating: 86,
        reviewBody: "Keep this review", listenCount: 3, firstListenedAt: new Date("2022-01-01"), totalTracks: 10,
      },
      { slug: "the-record-deluxe", title: "The Record (Deluxe Edition)", listenCount: 2, firstListenedAt: earlier },
      { slug: "reissue", title: "An alternate title", mbid, status: "pending_review", listenCount: 1, lastListenedAt: later },
      { slug: "unrelated", title: "The Record" },
    ]).returning();
    const [artist, otherArtist, featured] = await db.insert(artists).values([
      { slug: "artist", name: "The Artist" }, { slug: "other", name: "Another Artist" }, { slug: "featured", name: "Guest" },
    ]).returning();
    await db.insert(albumArtists).values([
      { albumId: standard.id, artistId: artist.id, position: 0 },
      { albumId: deluxe.id, artistId: featured.id, position: 0, role: "featured" },
      { albumId: deluxe.id, artistId: artist.id, position: 1 },
      { albumId: unrelated.id, artistId: otherArtist.id, position: 0 },
    ]);
    return { standard, deluxe, remaster, unrelated, earlier, later };
  }

  it("merges three selected editions while preserving history and resolving conflicts", async () => {
    const { standard, deluxe, remaster, unrelated, earlier, later } = await seed();
    const [rock, jazz] = await db.insert(genres).values([{ slug: "rock", name: "Rock" }, { slug: "jazz", name: "Jazz" }]).returning();
    const [firstList, secondList] = await db.insert(lists).values([
      { slug: "first", title: "First" }, { slug: "second", title: "Second" },
    ]).returning();
    const [keepItem, , moveItem] = await db.insert(listItems).values([
      { listId: firstList.id, albumId: standard.id, position: 4, blurb: "Target entry" },
      { listId: firstList.id, albumId: deluxe.id, position: 1, blurb: "Conflicting entry" },
      { listId: secondList.id, albumId: remaster.id, position: 2, blurb: "Move this entry" },
      { listId: secondList.id, albumId: deluxe.id, position: 3, blurb: "Later source entry" },
    ]).returning();
    await db.insert(albumGenres).values([
      { genreId: rock.id, albumId: standard.id, weight: 0.5 },
      { genreId: rock.id, albumId: deluxe.id, weight: 0.875, source: "manual" },
      { genreId: rock.id, albumId: remaster.id, weight: 0.75 },
      { genreId: jazz.id, albumId: remaster.id, weight: 0.625 },
    ]);
    const [keepLike, , moveLike] = await db.insert(likes).values([
      { albumId: standard.id, visitorHash: "overlap" },
      { albumId: deluxe.id, visitorHash: "overlap" },
      { albumId: remaster.id, visitorHash: "source-only", createdAt: earlier },
      { albumId: deluxe.id, visitorHash: "source-only", createdAt: later },
    ]).returning();
    const firstEvent = new Date("2019-01-01T00:00:00Z");
    const history = await db.insert(listenEvents).values([
      { albumId: deluxe.id, source: "manual", listenedAt: firstEvent },
      { albumId: remaster.id, source: "spotify", listenedAt: later },
    ]).returning();
    await db.insert(jobs).values({ type: "enrich_album", payload: { albumId: deluxe.id } });

    const response = await post({ action: "merge", targetId: standard.id, sourceIds: [deluxe.id, remaster.id] });
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toEqual({ groups: [], ignoredGroups: [], likedMatches: [] });
    expect(await db.select().from(albums)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: standard.id, rating: 86, reviewBody: "Keep this review", listenCount: 6, firstListenedAt: firstEvent, lastListenedAt: later }),
      expect.objectContaining({ id: unrelated.id }),
    ]));
    expect(await db.$count(albums)).toBe(2);
    expect(await db.select().from(listenEvents)).toEqual(expect.arrayContaining(history.map((event) => ({ ...event, albumId: standard.id }))));
    expect(await db.select().from(listItems)).toEqual(expect.arrayContaining([keepItem, { ...moveItem, albumId: standard.id }]));
    expect(await db.$count(listItems)).toBe(2);
    expect(await db.select().from(albumGenres)).toEqual(expect.arrayContaining([
      { albumId: standard.id, genreId: rock.id, weight: 0.875, source: "manual" },
      { albumId: standard.id, genreId: jazz.id, weight: 0.625, source: "provider" },
    ]));
    expect(await db.select().from(likes)).toEqual(expect.arrayContaining([keepLike, { ...moveLike, albumId: standard.id }]));
    expect(await db.$count(likes)).toBe(2);
    expect(await db.select().from(jobs)).toMatchObject([{ type: "recompute_metadata_vec", payload: { albumId: standard.id } }]);
    expect((await post({ action: "merge", targetId: standard.id, sourceIds: [deluxe.id] })).status).toBe(409);
  });

  it("rolls back related moves when a late merge write fails", async () => {
    const { standard, deluxe, earlier } = await seed();
    await db.update(albums).set({ listenCount: 2_147_483_647 }).where(eq(albums.id, standard.id));
    const [event] = await db.insert(listenEvents).values({ albumId: deluxe.id, source: "manual", listenedAt: earlier }).returning();
    await expect(post({ action: "merge", targetId: standard.id, sourceIds: [deluxe.id] }))
      .rejects.toMatchObject({ cause: { code: "22003" } });
    expect(await db.select().from(listenEvents)).toEqual([event]);
    expect(await db.$count(albums)).toBe(4);
    expect(await db.$count(jobs)).toBe(0);
  });

  it.each(["reviewed", "pending_review", "in_progress"] as const)("protects a %s source when a queued edition is marked Keep", async (status) => {
    const { standard, deluxe, earlier } = await seed();
    await db.update(albums).set({ status, spotifyId: "S".repeat(22) }).where(eq(albums.id, standard.id));
    const [event] = await db.insert(listenEvents).values({ albumId: standard.id, source: "manual", listenedAt: earlier }).returning();
    const [track] = await db.insert(tracks).values({ albumId: standard.id, trackNumber: 1, title: "Keep this track" }).returning();

    const response = await post({ action: "merge", targetId: deluxe.id, sourceIds: [standard.id] });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "Keep a logged edition when merging it with a Listen-to entry." });
    expect(await db.select().from(albums).where(eq(albums.id, standard.id))).toMatchObject([{ status, rating: 86, reviewBody: "Keep this review" }]);
    expect(await db.select().from(listenEvents)).toEqual([event]);
    expect(await db.select().from(tracks)).toEqual([track]);
    expect(await db.$count(appSettings, eq(appSettings.key, ignoredLibrarySpotifyIdsKey))).toBe(0);
  });

  it("refreshes liked matches after a catalog change and remembers a removed Spotify ID", async () => {
    const { standard } = await seed();
    const spotifyId = "S".repeat(22);
    await db.update(albums).set({ spotifyId }).where(eq(albums.id, standard.id));
    const exact = "A".repeat(22);
    const special = "B".repeat(22);
    await db.insert(appSettings).values({ key: likedAlbumsCacheKey, value: Object.fromEntries([
      [exact, "The Record"], [special, "The Record (Special Edition)"],
    ].map(([spotifyId, title]) => [spotifyId, {
      spotifyId, title, artistNames: ["The Artist"], artistSpotifyIds: [], albumType: "album",
      likedTracks: [{ spotifyId: "track", title: "Song", addedAt: "2026-12-01T12:00:00Z" }],
    }])) });

    expect(await (await read()).json()).toMatchObject({ likedMatches: [{ spotifyId: special, potentialDuplicates: [{ id: standard.id }] }] });
    const response = await post({ action: "delete", albumIds: [standard.id] });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ likedMatches: [] });
    expect(await db.select({ value: appSettings.value }).from(appSettings).where(eq(appSettings.key, ignoredLibrarySpotifyIdsKey)))
      .toEqual([{ value: [spotifyId] }]);
  });

  it("deletes a selected edition and validates that the selection belongs to a current group", async () => {
    const { standard, deluxe, remaster, unrelated } = await seed();
    expect((await post({ action: "delete", albumIds: [deluxe.id, unrelated.id] })).status).toBe(409);
    expect((await post({ action: "delete", albumIds: [unrelated.id] })).status).toBe(409);
    const response = await post({ action: "delete", albumIds: [deluxe.id] });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ groups: [{ albumIds: [standard.id, remaster.id].sort(), matchReason: "mbid" }] });
    expect(await db.$count(albums)).toBe(3);
  });

  it("rejects a merge whose source only matches through another group member", async () => {
    const { deluxe, remaster } = await seed();
    const response = await post({ action: "merge", targetId: remaster.id, sourceIds: [deluxe.id] });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "Each source must match the kept edition by artist and title or MusicBrainz." });
    expect(await db.$count(albums)).toBe(4);
  });

  it("rejects merging a solo release and a collaboration into an uncredited keeper", async () => {
    const { standard, deluxe, remaster } = await seed();
    const [collaborator] = await db.insert(artists).values({ slug: "collaborator", name: "Collaborator" }).returning();
    await db.insert(albumArtists).values({ albumId: deluxe.id, artistId: collaborator.id, position: 2 });
    await db.update(albums).set({ mbid: standard.mbid }).where(eq(albums.id, deluxe.id));
    const [event] = await db.insert(listenEvents).values({
      albumId: standard.id, source: "manual", listenedAt: new Date("2026-01-01"),
    }).returning();

    const { groups } = await (await read()).json() as DuplicateReview;
    expect(groups).toHaveLength(1);
    expect(groups[0].albumIds).toHaveLength(2);
    expect(groups[0].albumIds).toContain(remaster.id);
    expect((await post({ action: "merge", targetId: remaster.id, sourceIds: [standard.id, deluxe.id] })).status).toBe(409);
    expect(await db.$count(albums)).toBe(4);
    expect(await db.select().from(listenEvents)).toEqual([event]);
  });

  it("rejects a merge of same-named artists with distinct Spotify artist IDs", async () => {
    const { standard, deluxe } = await seed();
    const [homonym] = await db.insert(artists).values({ slug: "homonym", name: "The Artist", spotifyId: "other-id" }).returning();
    await db.update(artists).set({ spotifyId: "first-id" }).where(eq(artists.slug, "artist"));
    await db.delete(albumArtists).where(eq(albumArtists.albumId, deluxe.id));
    await db.insert(albumArtists).values({ albumId: deluxe.id, artistId: homonym.id, position: 0 });
    await db.update(albums).set({ mbid: standard.mbid }).where(eq(albums.id, deluxe.id));
    const response = await post({ action: "merge", targetId: standard.id, sourceIds: [deluxe.id] });
    expect(response.status).toBe(409);
    expect(await db.$count(albums)).toBe(4);
  });

  it.each(["MusicBrainz", "edition title"])("requires stronger evidence to merge conflicting same-title releases using %s", async (evidence) => {
    const { standard, deluxe } = await seed();
    await db.update(albums).set({ releaseYear: 2000 }).where(eq(albums.id, standard.id));
    await db.update(albums).set({ title: "The Record", releaseYear: 2010, totalTracks: 12 }).where(eq(albums.id, deluxe.id));
    const action = { action: "merge", targetId: standard.id, sourceIds: [deluxe.id] };
    const rejected = await post(action);
    expect(rejected.status).toBe(409);
    expect(await rejected.json()).toMatchObject({ error: expect.stringContaining("different track counts or release years") });
    expect(await db.$count(albums)).toBe(4);
    expect((await getQueue()).albums).toEqual(expect.arrayContaining([expect.objectContaining({ id: deluxe.id, loggedEdition: null })]));

    const proof = evidence === "MusicBrainz" ? { mbid: standard.mbid } : { title: "The Record (Deluxe Edition)" };
    await db.update(albums).set(proof).where(eq(albums.id, deluxe.id));
    expect((await post(action)).status).toBe(200);
    expect(await db.$count(albums)).toBe(3);
  });

  it("requires a shared MusicBrainz ID when apparent edition differences are just dash spacing", async () => {
    const { standard, deluxe } = await seed();
    await db.update(albums).set({ title: "The Record - Deluxe", releaseYear: 2000 }).where(eq(albums.id, standard.id));
    await db.update(albums).set({ title: "The Record—Deluxe", releaseYear: 2010 }).where(eq(albums.id, deluxe.id));
    const action = { action: "merge", targetId: standard.id, sourceIds: [deluxe.id] };
    expect((await post(action)).status).toBe(409);
    await db.update(albums).set({ mbid: standard.mbid }).where(eq(albums.id, deluxe.id));
    expect((await post(action)).status).toBe(200);
  });

  it("preserves the keeper's own partial spin and clears other editions on merge", async () => {
    const { standard, deluxe } = await seed();
    await db.update(albums).set({ status: "in_progress" }).where(eq(albums.id, standard.id));
    const completed = { durationMs: 100, playedMs: 100, completed: true };
    const [own] = await db.insert(inProgressTracks).values([
      { albumId: standard.id, trackSpotifyId: "keeper-track", ...completed },
      { albumId: standard.id, trackSpotifyId: aliasedTrackPrefix("old-edition") + "alternate-track", ...completed },
      { albumId: deluxe.id, trackSpotifyId: "source-track", ...completed },
    ]).returning();
    expect((await post({ action: "merge", targetId: standard.id, sourceIds: [deluxe.id] })).status).toBe(200);
    expect(await db.select().from(inProgressTracks)).toEqual([own]);
  });

  it("ignores and restores a whole group and matches ignored album IDs after a key change", async () => {
    const { standard, deluxe, remaster } = await seed();
    const { groups: [group] } = await (await read()).json() as DuplicateReview;
    expect(group).toMatchObject({
      title: "The Record", artistName: "The Artist", matchReason: "both",
      editions: expect.arrayContaining([
        expect.objectContaining({ id: standard.id, status: "reviewed", rating: 86, totalTracks: 10, matchReason: "both" }),
        expect.objectContaining({ id: deluxe.id, artistName: "The Artist", status: "listen_to", matchReason: "title" }),
        expect.objectContaining({ id: remaster.id, matchReason: "mbid" }),
      ]),
    });
    expect((await getQueue()).albums).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: deluxe.id, loggedEdition: expect.objectContaining({ slug: standard.slug, title: standard.title, status: "reviewed" }) }),
    ]));
    const result = await post({ action: "ignore", groupKey: group.groupKey, albumIds: [...group.albumIds].reverse() });
    expect(await result.json()).toMatchObject({ groups: [], ignoredGroups: [{ groupKey: group.groupKey, albumIds: group.albumIds }] });
    const [newEdition] = await db.insert(albums).values({
      slug: "new-edition", title: "New edition", mbid: standard.mbid,
    }).returning();
    expect(await (await read()).json()).toMatchObject({
      groups: [], ignoredGroups: [{ editions: expect.arrayContaining([expect.objectContaining({ id: newEdition.id })]) }],
    });
    await db.delete(albums).where(eq(albums.id, newEdition.id));
    const key = randomUUID();
    await db.update(albums).set({ mbid: key }).where(sql`${albums.id} in (${standard.id}, ${remaster.id})`);
    expect((await getQueue()).albums).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: deluxe.id, loggedEdition: null }),
    ]));
    expect(await (await read()).json()).toMatchObject({ groups: [], ignoredGroups: [{ groupKey: group.groupKey }] });
    expect(await (await post({ action: "unignore", groupKey: group.groupKey })).json())
      .toMatchObject({ groups: [{ albumIds: group.albumIds }], ignoredGroups: [] });
    expect((await getQueue()).albums).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: deluxe.id, loggedEdition: expect.objectContaining({ slug: standard.slug, title: standard.title, status: "reviewed" }) }),
    ]));
  });

  it("retains ignored entries for restore after their editions disappear", async () => {
    await seed();
    const { groups: [group] } = await (await read()).json() as DuplicateReview;
    await post({ action: "ignore", groupKey: group.groupKey, albumIds: group.albumIds });
    await db.delete(albums);
    expect(await (await read()).json()).toMatchObject({ ignoredGroups: [{ groupKey: group.groupKey, editions: [] }] });
    await post({ action: "unignore", groupKey: group.groupKey });
    expect(await db.select({ value: appSettings.value }).from(appSettings).where(eq(appSettings.key, ignoredDuplicateGroupsKey)))
      .toEqual([{ value: [] }]);
  });

  it.each([null, "stable-artist-id"])("keeps an ignored group after an artist rename and edition addition with Spotify ID %s", async (spotifyId) => {
    const { standard, deluxe } = await seed();
    await db.update(albums).set({ mbid: null }).where(eq(albums.id, standard.id));
    const [artist] = await db.update(artists).set({ spotifyId }).where(eq(artists.slug, "artist")).returning();
    const { groups: [group] } = await (await read()).json() as DuplicateReview;
    expect(group.albumIds).toEqual([standard.id, deluxe.id].sort());
    const response = await post({ action: "ignore", groupKey: group.groupKey, albumIds: group.albumIds });
    expect(response.status).toBe(200);

    await db.update(artists).set({ name: "Renamed Artist" }).where(eq(artists.id, artist.id));
    const [newEdition] = await db.insert(albums).values({ slug: "expanded", title: "The Record (Expanded)" }).returning();
    await db.insert(albumArtists).values({ albumId: newEdition.id, artistId: artist.id, position: 0 });
    const current = await (await read()).json() as DuplicateReview;
    expect(current.groups).toEqual([]);
    expect(current.ignoredGroups).toMatchObject([{ artistName: "Renamed Artist", editions: expect.arrayContaining([
      expect.objectContaining({ id: newEdition.id }),
    ]) }]);
    const { ignoreId } = current.ignoredGroups[0];
    const restored = await post({ action: "unignore", groupKey: group.groupKey, ignoreId });
    const { groups: [restoredGroup] } = await restored.json() as DuplicateReview;
    expect(restoredGroup.albumIds).toEqual([standard.id, deluxe.id, newEdition.id].sort());
    expect(restoredGroup.groupKey === group.groupKey).toBe(Boolean(spotifyId));
  });

  it("restores only the selected ignored entry when legacy group keys collide", async () => {
    await seed();
    const [artist] = await db.select().from(artists).where(eq(artists.slug, "artist"));
    const another = await db.insert(albums).values([
      { slug: "another-standard", title: "Another Record" }, { slug: "another-deluxe", title: "Another Record (Deluxe)" },
    ]).returning();
    await db.insert(albumArtists).values(another.map(({ id }) => ({ albumId: id, artistId: artist.id, position: 0 })));
    const { groups } = await (await read()).json() as DuplicateReview;
    expect(groups).toHaveLength(2);
    const groupKey = groups[0].groupKey;
    const archived = groups.map(({ albumIds }) => ({ groupKey, albumIds, ignoredAt: new Date().toISOString() }));
    await db.insert(appSettings).values({ key: ignoredDuplicateGroupsKey, value: [...archived, archived[0]] });

    const before = await (await read()).json() as DuplicateReview;
    expect(before.groups).toEqual([]);
    expect(before.ignoredGroups).toHaveLength(2);
    expect(new Set(before.ignoredGroups.map(({ ignoreId }) => ignoreId)).size).toBe(2);
    expect((await post({ action: "unignore", groupKey })).status).toBe(409);

    const [first, second] = before.ignoredGroups;
    const response = await post({ action: "unignore", groupKey, ignoreId: first.ignoreId });
    expect(await response.json()).toMatchObject({
      groups: [{ albumIds: first.albumIds }], ignoredGroups: [{ ignoreId: second.ignoreId, albumIds: second.albumIds }],
    });
  });

  it("does not transfer an ignored key to a disjoint homonym group", async () => {
    await seed();
    const [oldArtist] = await db.update(artists).set({ spotifyId: "old-artist" }).where(eq(artists.slug, "artist")).returning();
    const { groups: [archived] } = await (await read()).json() as DuplicateReview;
    await post({ action: "ignore", groupKey: archived.groupKey, albumIds: archived.albumIds });
    await db.delete(albums);

    const [newArtist] = await db.insert(artists).values({ slug: "homonym", name: oldArtist.name, spotifyId: "new-artist" }).returning();
    const mbid = archived.editions.find((edition) => edition.mbid)?.mbid;
    const [standard, deluxe] = await db.insert(albums).values([
      { slug: "new-standard", title: "The Record", mbid },
      { slug: "new-deluxe", title: "The Record (Deluxe Edition)", mbid },
    ]).returning();
    await db.insert(albumArtists).values([standard, deluxe].map(({ id }) => ({ albumId: id, artistId: newArtist.id, position: 0 })));
    const { groups: [current] } = await (await read()).json() as DuplicateReview;
    expect(current.groupKey).not.toBe(archived.groupKey);

    // Historical keys could collide when two groups were never present at the same time.
    await db.update(appSettings).set({ value: [{ groupKey: current.groupKey, albumIds: archived.albumIds, ignoredAt: new Date().toISOString() }] })
      .where(eq(appSettings.key, ignoredDuplicateGroupsKey));
    expect(await (await read()).json()).toMatchObject({ groups: [{ groupKey: current.groupKey }], ignoredGroups: [{ editions: [] }] });
  });

  it("links to a visible in-progress edition and keeps its draft private", async () => {
    const { standard, deluxe, remaster, unrelated } = await seed();
    await db.update(albums).set({ hidden: true }).where(eq(albums.id, standard.id));
    await db.update(albums).set({ status: "in_progress", reviewBody: "Draft", notes: "Private", rating: 99 })
      .where(eq(albums.id, remaster.id));
    await db.update(albums).set({ mbid: standard.mbid }).where(eq(albums.id, deluxe.id));
    const { albums: rows } = await getQueue();
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: deluxe.id, loggedEdition: expect.objectContaining({ slug: remaster.slug, title: remaster.title, status: "in_progress" }) }),
      expect.objectContaining({ id: unrelated.id, loggedEdition: null }),
    ]));
    const detail = (slug: string) => albumDetail(new Request(origin + "/api/albums/" + slug), { params: Promise.resolve({ slug }) });
    expect((await detail(standard.slug)).status).toBe(404);
    expect(await (await detail(remaster.slug)).json()).toMatchObject({ status: "in_progress", reviewBody: null, notes: null, rating: null });
  });

  it("does not link an in-progress edition reachable only through a hidden bridge", async () => {
    const { standard, deluxe, remaster } = await seed();
    await db.update(albums).set({ hidden: true }).where(eq(albums.id, standard.id));
    await db.update(albums).set({ status: "in_progress" }).where(eq(albums.id, remaster.id));
    expect((await getQueue()).albums).toEqual(expect.arrayContaining([expect.objectContaining({ id: deluxe.id, loggedEdition: null })]));
    const detail = await albumDetail(new Request(origin + "/api/albums/" + remaster.slug), { params: Promise.resolve({ slug: remaster.slug }) });
    expect(detail.status).toBe(404);
  });
});
