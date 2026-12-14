import { and, asc, desc, eq, ilike, inArray, or, sql } from "drizzle-orm";

import { getDatabase } from "@/db";
import { albumArtists, albumGenres, albums, artists, externalDiscoveryCache, genres, jobs, tracks } from "@/db/schema";
import { adminAlbumFields } from "@/lib/admin-dashboard";
import { CmsError } from "@/lib/cms-api";
import type { AlbumInput, ArtistInput, GenreInput } from "@/lib/cms-input";
import { albumProviderFields, isProviderFieldLocked, mergeManualLocks } from "@/lib/field-locks";
import { queueMetadataVectorJobs, updateAlbumMetadataVector } from "@/lib/metadata-vec";
import { claimSlug } from "@/lib/slug";
import { normalizeYouTubeUrl } from "@/lib/youtube";

type Database = ReturnType<typeof getDatabase>["db"];
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

const albumFields = {
  id: albums.id,
  title: albums.title,
  slug: albums.slug,
  sortTitle: albums.sortTitle,
  releaseType: albums.releaseType,
  releaseDate: albums.releaseDate,
  releaseYear: albums.releaseYear,
  explicit: albums.explicit,
  totalTracks: albums.totalTracks,
  lengthMs: albums.lengthMs,
  avgTrackMs: albums.avgTrackMs,
  coverUrl: albums.coverUrl,
  coverPath: albums.coverPath,
  spotifyId: albums.spotifyId,
  spotifyUrl: albums.spotifyUrl,
  lastfmUrl: albums.lastfmUrl,
  lastfmListeners: albums.lastfmListeners,
  lastfmPlaycount: albums.lastfmPlaycount,
  deezerFans: albums.deezerFans,
  recordLabel: albums.recordLabel,
  originalReleaseYear: albums.originalReleaseYear,
  audioFeatures: albums.audioFeatures,
  mbid: albums.mbid,
  discogsId: albums.discogsId,
  appleMusicId: albums.appleMusicId,
  wpPostId: albums.wpPostId,
  rating: albums.rating,
  favorite: albums.favorite,
  notes: albums.notes,
  reviewBody: albums.reviewBody,
  unreleased: albums.unreleased,
  hidden: albums.hidden,
  status: albums.status,
  lockedFields: albums.lockedFields,
  providerMeta: albums.providerMeta,
  listenCount: albums.listenCount,
  firstListenedAt: albums.firstListenedAt,
  lastListenedAt: albums.lastListenedAt,
  emptyDiscoveryFetchedAt: albums.emptyDiscoveryFetchedAt,
  createdAt: albums.createdAt,
  updatedAt: albums.updatedAt,
  hasMetadataVec: sql<boolean>`${albums.metadataVec} is not null`,
  hasEffnetVec: sql<boolean>`${albums.effnetVec} is not null`,
  hasClapVec: sql<boolean>`${albums.clapVec} is not null`,
  hasMertVec: sql<boolean>`${albums.mertVec} is not null`,
  metadataVecPreview: sql<string | null>`left(${albums.metadataVec}::text, 96)`,
  effnetVecPreview: sql<string | null>`left(${albums.effnetVec}::text, 96)`,
  clapVecPreview: sql<string | null>`left(${albums.clapVec}::text, 96)`,
  mertVecPreview: sql<string | null>`left(${albums.mertVec}::text, 96)`,
  audioSourceUrl: sql<string | null>`${albums.providerMeta}->>'audioSourceUrl'`,
};

const trackFields = {
  id: tracks.id,
  title: tracks.title,
  position: tracks.position,
  discNumber: tracks.discNumber,
  trackNumber: tracks.trackNumber,
  durationMs: tracks.durationMs,
  explicit: tracks.explicit,
  spotifyId: tracks.spotifyId,
  previewUrl: tracks.previewUrl,
  deezerRank: tracks.deezerRank,
  lastfmListeners: tracks.lastfmListeners,
  lastfmPlaycount: tracks.lastfmPlaycount,
  bpm: tracks.bpm,
  musicalKey: tracks.musicalKey,
  loudnessDb: tracks.loudnessDb,
  audioFeatures: tracks.audioFeatures,
  spotifyLiked: tracks.spotifyLiked,
  hasEffnetVec: sql<boolean>`${tracks.effnetVec} is not null`,
  hasClapVec: sql<boolean>`${tracks.clapVec} is not null`,
  effnetVecPreview: sql<string | null>`left(${tracks.effnetVec}::text, 72)`,
  clapVecPreview: sql<string | null>`left(${tracks.clapVec}::text, 72)`,
  highlight: tracks.highlight,
};

function toSafeCount(value: bigint | null): number | string | null {
  if (value === null) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : value.toString();
}

export async function listAlbums({
  search, status, page, limit,
}: { search: string; status?: typeof albums.$inferSelect.status; page: number; limit: number }) {
  const { db } = getDatabase();
  const term = "%" + search.replace(/[\\%_]/g, "\\$&") + "%";
  const where = and(
    status ? eq(albums.status, status) : undefined,
    search ? or(
      ilike(albums.title, term),
      sql`exists (
        select 1 from album_artists aa join artists a on a.id = aa.artist_id
        where aa.album_id = ${albums.id} and a.name ilike ${term}
      )`,
    ) : undefined,
  );
  const [items, total] = await Promise.all([
    db.select({
      ...adminAlbumFields, slug: albums.slug, rating: albums.rating, releaseYear: albums.releaseYear,
      lockedFields: albums.lockedFields, hidden: albums.hidden,
    }).from(albums).where(where).orderBy(desc(albums.updatedAt), asc(albums.id)).limit(limit).offset((page - 1) * limit),
    db.$count(albums, where),
  ]);

  return { albums: items, page, limit, total };
}

async function readAlbum(db: Transaction, id: string) {
  const [album] = await db.select(albumFields).from(albums).where(eq(albums.id, id));
  if (!album) return null;

  const artistLinks = await db.select({ id: artists.id, name: artists.name, role: albumArtists.role })
    .from(albumArtists).innerJoin(artists, eq(albumArtists.artistId, artists.id))
    .where(eq(albumArtists.albumId, id)).orderBy(asc(albumArtists.position), asc(artists.id));
  const genreLinks = await db.select({ id: genres.id, name: genres.name, weight: albumGenres.weight })
    .from(albumGenres).innerJoin(genres, eq(albumGenres.genreId, genres.id))
    .where(eq(albumGenres.albumId, id)).orderBy(asc(genres.name), asc(genres.id));
  const tracklist = await db.select(trackFields).from(tracks).where(eq(tracks.albumId, id))
    .orderBy(asc(tracks.discNumber), asc(tracks.trackNumber), asc(tracks.id));
  const albumJobs = await db.select({
    id: jobs.id,
    type: jobs.type,
    status: jobs.status,
    attempts: jobs.attempts,
    lastError: jobs.lastError,
    runAfter: jobs.runAfter,
    createdAt: jobs.createdAt,
    updatedAt: jobs.updatedAt,
  }).from(jobs).where(sql`${jobs.payload}->>'albumId' = ${id}`).orderBy(desc(jobs.updatedAt)).limit(12);

  return {
    ...album,
    audioSourceUrl: album.audioSourceUrl ? normalizeYouTubeUrl(album.audioSourceUrl) : null,
    lastfmListeners: toSafeCount(album.lastfmListeners),
    lastfmPlaycount: toSafeCount(album.lastfmPlaycount),
    firstListenedAt: album.firstListenedAt?.toISOString() ?? null,
    lastListenedAt: album.lastListenedAt?.toISOString() ?? null,
    emptyDiscoveryFetchedAt: album.emptyDiscoveryFetchedAt?.toISOString() ?? null,
    createdAt: album.createdAt.toISOString(),
    updatedAt: album.updatedAt.toISOString(),
    artists: artistLinks,
    genres: genreLinks,
    tracks: tracklist.map((track) => ({
      ...track,
      lastfmListeners: toSafeCount(track.lastfmListeners),
      lastfmPlaycount: toSafeCount(track.lastfmPlaycount),
    })),
    jobs: albumJobs.map((job) => ({
      ...job,
      runAfter: job.runAfter.toISOString(),
      createdAt: job.createdAt.toISOString(),
      updatedAt: job.updatedAt.toISOString(),
    })),
  };
}

export type AlbumDetail = NonNullable<Awaited<ReturnType<typeof readAlbum>>>;
export type AlbumTrack = AlbumDetail["tracks"][number];

export function getAlbum(id: string) {
  return getDatabase().db.transaction((tx) => readAlbum(tx, id), {
    isolationLevel: "repeatable read", accessMode: "read only",
  });
}

export type AudioSourceTrackAssignment =
  | { kind: "video"; videoId: string }
  | { kind: "chapter"; startSeconds: number; endSeconds: number };
export type AudioSourceTrackMap = Record<string, AudioSourceTrackAssignment>;

export async function saveAlbumAudioSource(
  id: string,
  audioSourceUrl: string | null,
  reembed: boolean,
  importTracks?: ReadonlyArray<{ title: string; durationMs: number | null }>,
  trackMap?: AudioSourceTrackMap,
) {
  const { db } = getDatabase();
  return db.transaction(async (tx) => {
    const now = new Date();
    const hasTrackMap = Boolean(audioSourceUrl && trackMap && Object.keys(trackMap).length > 0);
    // Updating the album locks its row and serializes concurrent requests for this album.
    const providerMetaExpr = audioSourceUrl
      ? hasTrackMap
        ? sql`jsonb_set(jsonb_set(${albums.providerMeta}, '{audioSourceUrl}', to_jsonb(${audioSourceUrl}::text)), '{audioSourceTrackMap}', ${JSON.stringify(trackMap)}::jsonb)`
        : sql`jsonb_set(${albums.providerMeta} - 'audioSourceTrackMap', '{audioSourceUrl}', to_jsonb(${audioSourceUrl}::text))`
      : sql`${albums.providerMeta} - 'audioSourceUrl' - 'audioSourceTrackMap'`;
    const [album] = await tx.update(albums).set({
      providerMeta: providerMetaExpr,
      updatedAt: now,
    }).where(eq(albums.id, id)).returning({ id: albums.id, lengthMs: albums.lengthMs });
    if (!album) throw new CmsError("Album not found.", 404);

    let importedTracks = 0;
    if (audioSourceUrl && importTracks?.length) {
      const existing = await tx.select({ id: tracks.id }).from(tracks).where(eq(tracks.albumId, album.id)).limit(1);
      if (existing.length === 0) {
        await tx.insert(tracks).values(
          importTracks.map((track, idx) => ({
            albumId: album.id,
            discNumber: 1,
            trackNumber: idx + 1,
            title: track.title,
            durationMs: track.durationMs,
          })),
        );
        importedTracks = importTracks.length;
        const totalMs = importTracks.reduce((sum, track) => sum + (track.durationMs ?? 0), 0);
        if (album.lengthMs === null && totalMs > 0) {
          await tx.update(albums).set({ lengthMs: totalMs }).where(eq(albums.id, album.id));
        }
      }
    }

    if (!reembed || !audioSourceUrl) return { audioSourceUrl, queued: false, ...(importedTracks ? { importedTracks } : {}) };

    // A running job may have read the old source. Reuse a job that has yet to run again.
    const [job] = await tx.select({ id: jobs.id }).from(jobs).where(and(
      eq(jobs.type, "embed_audio"),
      sql`${jobs.payload}->>'albumId' = ${album.id}`,
      inArray(jobs.status, ["pending", "failed"]),
    )).orderBy(sql`(${jobs.status} = 'pending') desc`, desc(jobs.updatedAt), asc(jobs.id)).limit(1).for("update");
    if (job) {
      await tx.update(jobs).set({
        status: "pending", attempts: 0, lastError: null, runAfter: now, updatedAt: now,
      }).where(eq(jobs.id, job.id));
    } else {
      await tx.insert(jobs).values({ type: "embed_audio", payload: { albumId: album.id } });
    }
    return { audioSourceUrl, queued: true, ...(importedTracks ? { importedTracks } : {}) };
  });
}

export async function resolveArtist(tx: Transaction, link: NonNullable<AlbumInput["artists"]>[number], lockName = true) {
  if ("id" in link) {
    const [row] = await tx.select({ id: artists.id }).from(artists).where(eq(artists.id, link.id));
    if (!row) throw new CmsError("Artist does not exist.");
    return row.id;
  }

  const lookup = () => tx.select({ id: artists.id }).from(artists)
    .where(sql`lower(${artists.name}) = lower(${link.name})`).orderBy(artists.id).limit(1);
  const [existing] = await lookup();
  if (existing) return existing.id;
  const row = await claimSlug(link.name, "artist", async (slug) => {
    const [inserted] = await tx.insert(artists).values({ name: link.name, slug, lockedFields: lockName ? { name: true } : {} })
      .onConflictDoNothing({ target: artists.slug }).returning({ id: artists.id });
    return inserted ?? (await lookup())[0];
  });
  return row.id;
}

async function resolveGenre(tx: Transaction, link: NonNullable<AlbumInput["genres"]>[number]) {
  if ("id" in link) {
    const [row] = await tx.select({ id: genres.id }).from(genres).where(eq(genres.id, link.id));
    if (!row) throw new CmsError("Genre does not exist.");
    return row.id;
  }

  const lookup = () => tx.select({ id: genres.id }).from(genres)
    .where(sql`lower(${genres.name}) = lower(${link.name})`).orderBy(genres.id).limit(1);
  const [existing] = await lookup();
  if (existing) return existing.id;
  const row = await claimSlug(link.name, "genre", async (slug) => {
    const [inserted] = await tx.insert(genres).values({ name: link.name, slug })
      .onConflictDoNothing({ target: genres.slug }).returning({ id: genres.id });
    return inserted ?? (await lookup())[0];
  });
  return row.id;
}

async function saveArtistLinks(
  tx: Transaction, albumId: string, links: NonNullable<AlbumInput["artists"]>,
) {
  const existing = await tx.select().from(albumArtists).where(eq(albumArtists.albumId, albumId));
  const rows = new Map<string, typeof albumArtists.$inferInsert>();
  for (const link of links) {
    const artistId = await resolveArtist(tx, link);
    if (!rows.has(artistId)) {
      const previous = existing.find((row) => row.artistId === artistId);
      rows.set(artistId, {
        albumId, artistId, position: rows.size, role: ("role" in link ? link.role : undefined) ?? previous?.role,
      });
    }
  }
  const changed = existing.length !== rows.size || existing.some(({ artistId, position, role }) => {
    const row = rows.get(artistId);
    return row?.position !== position || row.role !== role;
  });
  if (!changed) return false;

  await tx.delete(albumArtists).where(eq(albumArtists.albumId, albumId));
  if (rows.size) await tx.insert(albumArtists).values([...rows.values()]);
  return true;
}

async function saveGenreLinks(
  tx: Transaction, albumId: string, links: NonNullable<AlbumInput["genres"]>,
) {
  const existing = await tx.select().from(albumGenres).where(eq(albumGenres.albumId, albumId));
  const rows = new Map<string, typeof albumGenres.$inferInsert>();
  for (const link of links) {
    const genreId = await resolveGenre(tx, link);
    if (!rows.has(genreId)) {
      const previous = existing.find((row) => row.genreId === genreId);
      rows.set(genreId, {
        albumId, genreId, source: previous?.source ?? "manual",
        weight: ("weight" in link ? link.weight : undefined) ?? previous?.weight,
      });
    }
  }
  await tx.delete(albumGenres).where(eq(albumGenres.albumId, albumId));
  if (rows.size) await tx.insert(albumGenres).values([...rows.values()]);
}

export async function saveAlbumTracks(tx: Transaction, albumId: string, items: NonNullable<AlbumInput["tracks"]>) {
  const existing = await tx.select(trackFields).from(tracks).where(eq(tracks.albumId, albumId));
  const existingById = new Map(existing.map((track) => [track.id, track]));
  const retained: string[] = [];
  const additions: typeof tracks.$inferInsert[] = [];
  for (const { id, ...item } of items) {
    if (id) {
      if (!existingById.has(id)) throw new CmsError("Track does not belong to this album.");
      retained.push(id);
      await tx.update(tracks).set(item).where(eq(tracks.id, id));
    } else {
      additions.push({ albumId, ...item });
    }
  }

  const removed = existing.filter((track) => !retained.includes(track.id)).map((track) => track.id);
  if (removed.length) await tx.delete(tracks).where(inArray(tracks.id, removed));
  if (additions.length) await tx.insert(tracks).values(additions);
}

export async function saveAlbum(input: AlbumInput, id?: string) {
  const { db } = getDatabase();
  const {
    artists: artistLinks, genres: genreLinks, tracks: tracklist, trackHighlights,
    lockedFields, unlockAll, lastfmPlaycount, ...metadata
  } = input;
  const fields = {
    ...metadata,
    lastfmPlaycount: lastfmPlaycount == null ? lastfmPlaycount : BigInt(lastfmPlaycount),
  };
  if (fields.coverUrl && fields.coverPath === undefined) fields.coverPath = null;
  const edited = albumProviderFields.filter((field) => Object.hasOwn(input, field));
  return db.transaction(async (tx) => {
    let albumId: string;
    let titleChanged = false;
    if (id) {
      const [old] = await tx.select({ title: albums.title, lockedFields: albums.lockedFields })
        .from(albums).where(eq(albums.id, id)).for("update");
      if (!old) throw new CmsError("Album not found.", 404);

      titleChanged = fields.title !== undefined && fields.title !== old.title;
      await tx.update(albums).set({
        ...fields,
        lockedFields: mergeManualLocks(old.lockedFields, edited, { ...lockedFields, unlockAll: unlockAll === true }),
        updatedAt: new Date(),
      }).where(eq(albums.id, id));
      albumId = id.toLowerCase();
    } else {
      const title = input.title!;
      const values = { ...fields, title, lockedFields: mergeManualLocks({}, edited, {
        ...lockedFields, unlockAll: unlockAll === true,
      }) };
      if (fields.slug) {
        [albumId] = (await tx.insert(albums).values({ ...values, slug: fields.slug })
          .returning({ id: albums.id })).map((row) => row.id);
      } else {
        const row = await claimSlug(title, "album", async (slug) => (
          await tx.insert(albums).values({ ...values, slug })
            .onConflictDoNothing({ target: albums.slug }).returning({ id: albums.id })
        )[0]);
        albumId = row.id;
      }
    }

    const artistsChanged = artistLinks && await saveArtistLinks(tx, albumId, artistLinks);
    if (id && (titleChanged || artistsChanged)) {
      await tx.delete(externalDiscoveryCache).where(eq(externalDiscoveryCache.sourceAlbumId, albumId));
      await tx.update(albums).set({ emptyDiscoveryFetchedAt: null }).where(eq(albums.id, albumId));
    }
    if (genreLinks) await saveGenreLinks(tx, albumId, genreLinks);
    if (tracklist) await saveAlbumTracks(tx, albumId, tracklist);
    for (const [trackId, highlight] of Object.entries(trackHighlights ?? {})) {
      const [track] = await tx.update(tracks).set({ highlight })
        .where(and(eq(tracks.albumId, albumId), eq(tracks.id, trackId))).returning({ id: tracks.id });
      if (!track) throw new CmsError("Track does not belong to this album.");
    }

    await updateAlbumMetadataVector(tx, albumId);
    return (await readAlbum(tx, albumId))!;
  });
}

export async function deleteAlbum(id: string) {
  const { db } = getDatabase();
  await db.transaction((tx) => deleteAlbumInTransaction(tx, id));
}

export async function deleteAlbumInTransaction(tx: Transaction, id: string) {
  const [row] = await tx.delete(albums).where(eq(albums.id, id)).returning({ id: albums.id });
  if (!row) throw new CmsError("Album not found.", 404);
  await tx.delete(jobs).where(and(
    inArray(jobs.type, ["enrich_album", "embed_audio", "recompute_metadata_vec"]),
    eq(jobs.status, "pending"),
    sql`${jobs.payload}->>'albumId' = ${row.id}`,
  ));
}

export async function queueAlbumRefresh(id: string) {
  const { db } = getDatabase();
  return db.transaction(async (tx) => {
    const [album] = await tx.select({ id: albums.id, lockedFields: albums.lockedFields })
      .from(albums).where(eq(albums.id, id)).for("update");
    if (!album) throw new CmsError("Album not found.", 404);

    const [active] = await tx.select({ id: jobs.id }).from(jobs).where(and(
      eq(jobs.type, "enrich_album"),
      inArray(jobs.status, ["pending", "running"]),
      sql`${jobs.payload}->>'albumId' = ${album.id}`,
    )).limit(1);
    const job = active ?? (await tx.insert(jobs).values({ type: "enrich_album", payload: { albumId: album.id } })
      .returning({ id: jobs.id }))[0];

    return {
      jobId: job.id,
      alreadyQueued: Boolean(active),
      skippedLockedFields: albumProviderFields.filter((field) => isProviderFieldLocked(album.lockedFields, field)),
    };
  });
}

export type CmsArtist = typeof artists.$inferSelect;
export type CmsGenre = typeof genres.$inferSelect;

export function listArtists() {
  return getDatabase().db.select().from(artists).orderBy(asc(artists.name), asc(artists.id));
}

export async function getArtist(id: string) {
  const [artist] = await getDatabase().db.select().from(artists).where(eq(artists.id, id));
  return artist;
}

export async function saveArtist(input: ArtistInput, id?: string) {
  const { db } = getDatabase();
  const { lockedFields, unlockAll, ...fields } = input;
  const edited = Object.keys(fields);
  if ("imageUrl" in fields || "imagePath" in fields) edited.push("image");
  const toggles = { ...lockedFields, unlockAll: unlockAll === true };
  if (id) {
    return db.transaction(async (tx) => {
      const [artist] = await tx.select({ name: artists.name, lockedFields: artists.lockedFields, spotifyId: artists.spotifyId })
        .from(artists).where(eq(artists.id, id)).for("update");
      if (!artist) throw new CmsError("Artist not found.", 404);

      const [updated] = await tx.update(artists).set({
        ...fields,
        ...(fields.spotifyId !== undefined && fields.spotifyId !== artist.spotifyId && {
          pendingImageUrl: null, pendingImageDetectedAt: null,
        }),
        lockedFields: mergeManualLocks(artist.lockedFields, edited, toggles), updatedAt: new Date(),
      }).where(eq(artists.id, id)).returning();
      if (updated.name !== artist.name) {
        await queueMetadataVectorJobs(tx, tx.select({ albumId: albumArtists.albumId }).from(albumArtists)
          .where(eq(albumArtists.artistId, id)));
      }
      return updated;
    });
  }

  const values = { ...fields, name: input.name!, lockedFields: mergeManualLocks({}, edited, toggles) };
  if (fields.slug) return (await db.insert(artists).values({ ...values, slug: fields.slug }).returning())[0];
  return claimSlug(values.name, "artist", async (slug) => (
    await db.insert(artists).values({ ...values, slug }).onConflictDoNothing({ target: artists.slug }).returning()
  )[0]);
}

export async function deleteArtist(id: string) {
  const [row] = await getDatabase().db.delete(artists).where(eq(artists.id, id)).returning({ id: artists.id });
  if (!row) throw new CmsError("Artist not found.", 404);
}

export function listGenres() {
  return getDatabase().db.select().from(genres).orderBy(asc(genres.name), asc(genres.id));
}

export async function saveGenre(input: GenreInput, id?: string) {
  const { db } = getDatabase();
  if (id) {
    return db.transaction(async (tx) => {
      const [genre] = await tx.select().from(genres).where(eq(genres.id, id)).for("update");
      if (!genre) throw new CmsError("Genre not found.", 404);
      if (!Object.keys(input).length) return genre;

      const [updated] = await tx.update(genres).set(input).where(eq(genres.id, id)).returning();
      if (updated.name !== genre.name) {
        await queueMetadataVectorJobs(tx, tx.select({ albumId: albumGenres.albumId }).from(albumGenres)
          .where(eq(albumGenres.genreId, id)));
      }
      return updated;
    });
  }
  const values = { ...input, name: input.name! };
  if (input.slug) return (await db.insert(genres).values({ ...values, slug: input.slug }).returning())[0];
  return claimSlug(values.name, "genre", async (slug) => (
    await db.insert(genres).values({ ...values, slug }).onConflictDoNothing({ target: genres.slug }).returning()
  )[0]);
}

export async function deleteGenre(id: string) {
  const [row] = await getDatabase().db.delete(genres).where(eq(genres.id, id)).returning({ id: genres.id });
  if (!row) throw new CmsError("Genre not found.", 404);
}
