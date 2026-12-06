import { and, asc, desc, eq, ilike, inArray, or, sql } from "drizzle-orm";

import { getDatabase } from "@/db";
import { albumArtists, albumGenres, albums, artists, genres, jobs, tracks } from "@/db/schema";
import { adminAlbumFields } from "@/lib/admin-dashboard";
import { CmsError } from "@/lib/cms-api";
import type { AlbumInput, ArtistInput, GenreInput } from "@/lib/cms-input";
import { albumProviderFields, isProviderFieldLocked, mergeManualLocks } from "@/lib/field-locks";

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
  coverUrl: albums.coverUrl,
  coverPath: albums.coverPath,
  spotifyId: albums.spotifyId,
  spotifyUrl: albums.spotifyUrl,
  lastfmUrl: albums.lastfmUrl,
  mbid: albums.mbid,
  discogsId: albums.discogsId,
  appleMusicId: albums.appleMusicId,
  rating: albums.rating,
  favorite: albums.favorite,
  notes: albums.notes,
  reviewBody: albums.reviewBody,
  unreleased: albums.unreleased,
  hidden: albums.hidden,
  status: albums.status,
  lockedFields: albums.lockedFields,
  listenCount: albums.listenCount,
};

const trackFields = {
  id: tracks.id,
  title: tracks.title,
  discNumber: tracks.discNumber,
  trackNumber: tracks.trackNumber,
  durationMs: tracks.durationMs,
  explicit: tracks.explicit,
  spotifyId: tracks.spotifyId,
  previewUrl: tracks.previewUrl,
  highlight: tracks.highlight,
};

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
      ...adminAlbumFields, lockedFields: albums.lockedFields, hidden: albums.hidden,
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
  return { ...album, artists: artistLinks, genres: genreLinks, tracks: tracklist };
}

export type AlbumDetail = NonNullable<Awaited<ReturnType<typeof readAlbum>>>;
export type AlbumTrack = AlbumDetail["tracks"][number];

export function getAlbum(id: string) {
  return getDatabase().db.transaction((tx) => readAlbum(tx, id), {
    isolationLevel: "repeatable read", accessMode: "read only",
  });
}

function baseSlug(name: string, fallback: string) {
  return name.normalize("NFKD").toLowerCase().replace(/\p{Mark}/gu, "")
    .replace(/[^\p{Letter}\p{Number}]+/gu, "-").slice(0, 230).replace(/^-|-$/g, "") || fallback;
}

async function claimSlug<T>(name: string, fallback: string, insert: (slug: string) => Promise<T | undefined>) {
  const base = baseSlug(name, fallback);
  for (let index = 1; ; index++) {
    const row = await insert(index === 1 ? base : `${base}-${index}`);
    if (row) return row;
  }
}

async function resolveArtist(tx: Transaction, link: NonNullable<AlbumInput["artists"]>[number]) {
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
    const [inserted] = await tx.insert(artists).values({ name: link.name, slug, lockedFields: { name: true } })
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
  await tx.delete(albumArtists).where(eq(albumArtists.albumId, albumId));
  if (rows.size) await tx.insert(albumArtists).values([...rows.values()]);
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

async function saveTracks(tx: Transaction, albumId: string, items: NonNullable<AlbumInput["tracks"]>) {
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
    lockedFields, unlockAll, ...fields
  } = input;
  if (fields.coverUrl && fields.coverPath === undefined) fields.coverPath = null;
  const edited = albumProviderFields.filter((field) => Object.hasOwn(input, field));
  return db.transaction(async (tx) => {
    let albumId: string;
    if (id) {
      const [old] = await tx.select({ lockedFields: albums.lockedFields })
        .from(albums).where(eq(albums.id, id)).for("update");
      if (!old) throw new CmsError("Album not found.", 404);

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

    if (artistLinks) await saveArtistLinks(tx, albumId, artistLinks);
    if (genreLinks) await saveGenreLinks(tx, albumId, genreLinks);
    if (tracklist) await saveTracks(tx, albumId, tracklist);
    for (const [trackId, highlight] of Object.entries(trackHighlights ?? {})) {
      const [track] = await tx.update(tracks).set({ highlight })
        .where(and(eq(tracks.albumId, albumId), eq(tracks.id, trackId))).returning({ id: tracks.id });
      if (!track) throw new CmsError("Track does not belong to this album.");
    }

    return (await readAlbum(tx, albumId))!;
  });
}

export async function deleteAlbum(id: string) {
  const { db } = getDatabase();
  await db.transaction(async (tx) => {
    const [row] = await tx.delete(albums).where(eq(albums.id, id)).returning({ id: albums.id });
    if (!row) throw new CmsError("Album not found.", 404);
    await tx.delete(jobs).where(and(
      eq(jobs.type, "enrich_album"), eq(jobs.status, "pending"), sql`${jobs.payload}->>'albumId' = ${row.id}`,
    ));
  });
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
      const [artist] = await tx.select({ lockedFields: artists.lockedFields })
        .from(artists).where(eq(artists.id, id)).for("update");
      if (!artist) throw new CmsError("Artist not found.", 404);

      const [updated] = await tx.update(artists).set({
        ...fields, lockedFields: mergeManualLocks(artist.lockedFields, edited, toggles), updatedAt: new Date(),
      }).where(eq(artists.id, id)).returning();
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
    const [row] = Object.keys(input).length
      ? await db.update(genres).set(input).where(eq(genres.id, id)).returning()
      : await db.select().from(genres).where(eq(genres.id, id));
    if (!row) throw new CmsError("Genre not found.", 404);
    return row;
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
