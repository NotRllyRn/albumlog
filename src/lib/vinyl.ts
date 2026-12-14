import { and, asc, eq, inArray, sql } from "drizzle-orm";
import sharp from "sharp";

import { albumArtists, albumGenres, albums, artists, genres, inProgressTracks, listenEvents, tracks } from "@/db/schema";
import { albumProgress } from "@/lib/admin-dashboard";
import { deleteAlbumInTransaction, resolveArtist } from "@/lib/admin-cms";
import { normalizeBaseAlbumTitle, normalizeExactTitle, sameAlbumCredits } from "@/lib/album-identity";
import { CmsError } from "@/lib/cms-api";
import { albumCredits, type Database, primaryCredits, readCatalogCredits, type Transaction } from "@/lib/enrichment/catalog";
import { getDiscogsRelease, type DiscogsReleaseDetail, type DiscogsSearchCandidate } from "@/lib/enrichment/discogs";
import { downloadImage } from "@/lib/enrichment/media-download";
import {
  findVinylCandidatesForExtraction,
  identifyVinylFromImages,
  type VinylVisionExtraction,
} from "@/lib/enrichment/vinyl-vision";
import { readImage, storeImage } from "@/lib/media";
import { updateAlbumMetadataVector } from "@/lib/metadata-vec";
import { claimSlug } from "@/lib/slug";
import { queueListeningJobs } from "@/lib/tracker";
import { parseVinylPhotos, parseVinylScanState, type VinylScanState } from "@/lib/vinyl-scan-types";

export type ExistingCatalogMatch = {
  id: string;
  title: string;
  slug: string;
  status: typeof albums.$inferSelect.status;
  coverPath: string | null;
  coverUrl: string | null;
  artistName: string | null;
  matchReason: "discogs_id" | "title_artist";
};

export type VinylPressingMeta = {
  discogsId: string;
  label: string | null;
  catno: string | null;
  country: string | null;
  year: number | null;
  format: string | null;
};

export function vinylProgressKey(track: { id: string; spotifyId: string | null }): string {
  return track.spotifyId || `track:${track.id}`;
}

export async function findExistingCatalogMatches(
  db: Database | Transaction,
  queries: ReadonlyArray<{ key: string; discogsId?: string | null; title: string; artists: string[] }>,
): Promise<Map<string, ExistingCatalogMatch>> {
  const result = new Map<string, ExistingCatalogMatch>();
  if (!queries.length) return result;

  const discogsIds = [...new Set(queries.map((q) => q.discogsId).filter((id): id is string => Boolean(id)))];
  const byDiscogs = discogsIds.length
    ? await db.select({
      id: albums.id,
      title: albums.title,
      slug: albums.slug,
      status: albums.status,
      coverPath: albums.coverPath,
      coverUrl: albums.coverUrl,
      discogsId: albums.discogsId,
      artistName: sql<string | null>`(
        select string_agg(a.name, ', ' order by aa.position, a.name)
        from ${albumArtists} aa join ${artists} a on a.id = aa.artist_id
        where aa.album_id = ${albums.id}
      )`,
    }).from(albums).where(inArray(albums.discogsId, discogsIds))
    : [];

  const discogsMap = new Map(byDiscogs.map((row) => [row.discogsId!, row]));
  const remaining: typeof queries[number][] = [];
  for (const query of queries) {
    if (query.discogsId && discogsMap.has(query.discogsId)) {
      const row = discogsMap.get(query.discogsId)!;
      result.set(query.key, {
        id: row.id,
        title: row.title,
        slug: row.slug,
        status: row.status,
        coverPath: row.coverPath,
        coverUrl: row.coverUrl,
        artistName: row.artistName,
        matchReason: "discogs_id",
      });
    } else {
      remaining.push(query);
    }
  }
  if (!remaining.length) return result;

  // Match by normalized base title + primary artist credits.
  const allAlbums = await db.select({
    id: albums.id,
    title: albums.title,
    slug: albums.slug,
    status: albums.status,
    coverPath: albums.coverPath,
    coverUrl: albums.coverUrl,
  }).from(albums);
  const byBaseTitle = new Map<string, typeof allAlbums>();
  for (const album of allAlbums) {
    const base = normalizeBaseAlbumTitle(album.title);
    if (!base) continue;
    const list = byBaseTitle.get(base);
    if (list) list.push(album);
    else byBaseTitle.set(base, [album]);
  }

  const candidateIds = new Set<string>();
  const potentialByKey = new Map<string, typeof allAlbums>();
  for (const query of remaining) {
    const base = normalizeBaseAlbumTitle(query.title);
    const matches = base ? byBaseTitle.get(base) : undefined;
    if (!matches?.length) continue;
    potentialByKey.set(query.key, matches);
    for (const album of matches) candidateIds.add(album.id);
  }
  if (!candidateIds.size) return result;

  const creditRows = await db.select({
    albumId: albumArtists.albumId,
    artistName: artists.name,
    artistSpotifyId: artists.spotifyId,
    role: albumArtists.role,
  }).from(albumArtists)
    .innerJoin(artists, eq(albumArtists.artistId, artists.id))
    .where(inArray(albumArtists.albumId, [...candidateIds]))
    .orderBy(asc(albumArtists.position), asc(artists.id));
  const creditsByAlbum = Map.groupBy(creditRows, ({ albumId }) => albumId);

  for (const query of remaining) {
    const potentials = potentialByKey.get(query.key);
    if (!potentials?.length) continue;
    const queryCredits = query.artists.filter(Boolean).map((name) => ({ artistName: name, artistSpotifyId: null }));
    for (const album of potentials) {
      const albumCreditRows = creditsByAlbum.get(album.id) ?? [];
      const primary = primaryCredits(albumCreditRows);
      const matched = queryCredits.length
        ? sameAlbumCredits(queryCredits, primary)
        : !primary.length;
      if (matched) {
        result.set(query.key, {
          id: album.id,
          title: album.title,
          slug: album.slug,
          status: album.status,
          coverPath: album.coverPath,
          coverUrl: album.coverUrl,
          artistName: albumCreditRows.map((c) => c.artistName).join(", ") || null,
          matchReason: "title_artist",
        });
        break;
      }
    }
  }
  return result;
}

export async function attachCatalogMatches(
  db: Database | Transaction,
  candidates: ReadonlyArray<DiscogsSearchCandidate>,
): Promise<Array<DiscogsSearchCandidate & { existingMatch: ExistingCatalogMatch | null }>> {
  const matches = await findExistingCatalogMatches(
    db,
    candidates.map((candidate) => ({
      key: candidate.discogsId,
      discogsId: candidate.discogsId,
      title: candidate.title,
      artists: candidate.artist ? candidate.artist.split(/\s*,\s*/).filter(Boolean) : [],
    })),
  );
  return candidates.map((candidate) => ({
    ...candidate,
    existingMatch: matches.get(candidate.discogsId) ?? null,
  }));
}

async function resolveDiscogsGenre(tx: Transaction, name: string) {
  const [existing] = await tx.select({ id: genres.id }).from(genres)
    .where(sql`lower(${genres.name}) = lower(${name})`).orderBy(genres.id).limit(1);
  if (existing) return existing.id;
  const row = await claimSlug(name, "genre", async (slug) => {
    const [inserted] = await tx.insert(genres).values({ name, slug })
      .onConflictDoNothing({ target: genres.slug }).returning({ id: genres.id });
    if (inserted) return inserted;
    const [fallback] = await tx.select({ id: genres.id }).from(genres)
      .where(sql`lower(${genres.name}) = lower(${name})`).limit(1);
    return fallback;
  });
  return row.id;
}

async function applyVinylPositionsToExistingTracks(
  tx: Transaction,
  albumId: string,
  discogsTracks: DiscogsReleaseDetail["tracks"],
) {
  if (!discogsTracks.length) return;
  const existing = await tx.select({
    id: tracks.id,
    title: tracks.title,
    position: tracks.position,
    discNumber: tracks.discNumber,
    trackNumber: tracks.trackNumber,
  }).from(tracks).where(eq(tracks.albumId, albumId))
    .orderBy(asc(tracks.discNumber), asc(tracks.trackNumber), asc(tracks.id));

  if (!existing.length) {
    await tx.insert(tracks).values(discogsTracks.map((t) => ({
      albumId,
      discNumber: t.discNumber,
      trackNumber: t.trackNumber,
      position: t.position,
      title: t.title,
      durationMs: t.durationMs,
    })));
    return;
  }

  // Exact track count: align sequentially by track order.
  if (existing.length === discogsTracks.length) {
    for (let i = 0; i < existing.length; i++) {
      const pos = discogsTracks[i].position;
      if (pos && existing[i].position !== pos) {
        await tx.update(tracks).set({ position: pos }).where(eq(tracks.id, existing[i].id));
      }
    }
    return;
  }

  // Different track counts (e.g. deluxe vs LP): match by normalized title.
  const byTitle = new Map<string, string>();
  for (const dt of discogsTracks) {
    if (!dt.position) continue;
    const key = normalizeExactTitle(dt.title);
    if (key && !byTitle.has(key)) byTitle.set(key, dt.position);
  }
  for (const track of existing) {
    const pos = byTitle.get(normalizeExactTitle(track.title));
    if (pos && track.position !== pos) {
      await tx.update(tracks).set({ position: pos }).where(eq(tracks.id, track.id));
    }
  }
}

export type StartVinylTrackingInput = {
  discogsId: string;
  existingAlbumId?: string | null;
  startMode: "in_progress" | "pending_review";
  release?: DiscogsReleaseDetail;
  downloadCover?: (url: string) => Promise<string>;
};

export async function startVinylTracking(db: Database, input: StartVinylTrackingInput) {
  const release = input.release ?? await getDiscogsRelease(input.discogsId);
  if (!release) throw new CmsError("Discogs release not found.", 404);

  let storedCoverPath: string | null = null;
  if (release.coverUrl) {
    try {
      storedCoverPath = await (input.downloadCover ?? downloadImage)(release.coverUrl);
    } catch {
      storedCoverPath = null;
    }
  }

  const pressing: VinylPressingMeta = {
    discogsId: release.discogsId,
    label: release.recordLabel,
    catno: release.catno,
    country: release.country,
    year: release.releaseYear,
    format: release.formatSummary,
  };
  const now = new Date();

  return db.transaction(async (tx) => {
    if (input.existingAlbumId) {
      const [existing] = await tx.select({
        id: albums.id,
        title: albums.title,
        slug: albums.slug,
        status: albums.status,
        discogsId: albums.discogsId,
        recordLabel: albums.recordLabel,
        originalReleaseYear: albums.originalReleaseYear,
        coverPath: albums.coverPath,
        coverUrl: albums.coverUrl,
        totalTracks: albums.totalTracks,
        providerMeta: albums.providerMeta,
      }).from(albums).where(eq(albums.id, input.existingAlbumId)).for("update");
      if (!existing) throw new CmsError("Existing album not found.", 404);

      const alreadyPublished = existing.status === "reviewed" || existing.status === "pending_review";
      const nextStatus = alreadyPublished
        ? existing.status
        : input.startMode;
      const logVinylNow = input.startMode === "pending_review" || alreadyPublished;
      const mergedMeta: Record<string, unknown> = {
        ...existing.providerMeta,
        vinylPressing: pressing,
        ...(nextStatus === "in_progress" ? { activeMedium: "vinyl" } : {}),
      };
      if (logVinylNow) delete mergedMeta.activeMedium;

      const [updated] = await tx.update(albums).set({
        status: nextStatus,
        discogsId: existing.discogsId ?? release.discogsId,
        recordLabel: existing.recordLabel ?? release.recordLabel,
        originalReleaseYear: existing.originalReleaseYear ?? release.originalReleaseYear,
        coverPath: existing.coverPath ?? storedCoverPath,
        coverUrl: existing.coverUrl ?? release.coverUrl,
        totalTracks: existing.totalTracks ?? (release.tracks.length || null),
        providerMeta: mergedMeta,
        ...(logVinylNow ? {
          listenCount: sql`${albums.listenCount} + 1`,
          firstListenedAt: sql`coalesce(${albums.firstListenedAt}, ${now.toISOString()}::timestamptz)`,
          lastListenedAt: now,
        } : {
          lastListenedAt: now,
        }),
        updatedAt: now,
      }).where(eq(albums.id, existing.id)).returning({
        id: albums.id,
        title: albums.title,
        slug: albums.slug,
        status: albums.status,
        coverUrl: albums.coverUrl,
      });

      await applyVinylPositionsToExistingTracks(tx, existing.id, release.tracks);

      if (logVinylNow) {
        const trackCount = existing.totalTracks ?? (release.tracks.length || null);
        await tx.insert(listenEvents).values({
          albumId: existing.id,
          source: "vinyl",
          listenedAt: now,
          tracksPlayed: trackCount,
          totalTracks: trackCount,
          completionRatio: trackCount ? 1 : null,
        });
        await tx.delete(inProgressTracks).where(eq(inProgressTracks.albumId, existing.id));
      }

      await updateAlbumMetadataVector(tx, existing.id);
      await queueListeningJobs(tx, existing.id, true);
      const credits = await albumCredits(tx, existing.id);
      return {
        album: updated,
        artistName: credits.map((c) => c.name).join(", "),
        created: false,
        loggedSpin: logVinylNow,
        becamePendingReview: !alreadyPublished && input.startMode === "pending_review",
      };
    }

    const totalMs = release.tracks.reduce((sum, t) => sum + (t.durationMs ?? 0), 0);
    const totalTracks = release.tracks.length || null;
    const lengthMs = totalMs > 0 ? totalMs : null;
    const avgTrackMs = lengthMs && totalTracks ? Math.round(lengthMs / totalTracks) : null;
    const logVinylNow = input.startMode === "pending_review";
    const providerMeta: Record<string, unknown> = {
      vinylPressing: pressing,
      ...(input.startMode === "in_progress" ? { activeMedium: "vinyl" } : {}),
    };

    const inserted = await claimSlug(release.title, "album", async (slug) => {
      const [row] = await tx.insert(albums).values({
        title: release.title,
        slug,
        releaseType: release.releaseType,
        status: input.startMode,
        releaseDate: release.releaseDate,
        releaseYear: release.releaseYear,
        originalReleaseYear: release.originalReleaseYear,
        recordLabel: release.recordLabel,
        discogsId: release.discogsId,
        totalTracks,
        lengthMs,
        avgTrackMs,
        coverPath: storedCoverPath,
        coverUrl: release.coverUrl,
        listenCount: logVinylNow ? 1 : 0,
        firstListenedAt: logVinylNow ? now : null,
        lastListenedAt: now,
        providerMeta,
      }).onConflictDoNothing({ target: albums.slug }).returning({
        id: albums.id,
        title: albums.title,
        slug: albums.slug,
        status: albums.status,
        coverUrl: albums.coverUrl,
      });
      return row;
    });

    const linkedArtistIds = new Set<string>();
    for (const name of release.artists) {
      const artistId = await resolveArtist(tx, { name }, false);
      if (linkedArtistIds.has(artistId)) continue;
      await tx.insert(albumArtists).values({
        albumId: inserted.id,
        artistId,
        position: linkedArtistIds.size,
        role: "primary",
      }).onConflictDoNothing();
      linkedArtistIds.add(artistId);
    }

    const linkedGenreIds = new Set<string>();
    for (const tag of release.genres.slice(0, 5)) {
      const genreId = await resolveDiscogsGenre(tx, tag.name);
      if (linkedGenreIds.has(genreId)) continue;
      await tx.insert(albumGenres).values({
        albumId: inserted.id,
        genreId,
        weight: tag.weight,
        source: "discogs",
      }).onConflictDoNothing();
      linkedGenreIds.add(genreId);
    }

    if (release.tracks.length) {
      await tx.insert(tracks).values(release.tracks.map((t) => ({
        albumId: inserted.id,
        discNumber: t.discNumber,
        trackNumber: t.trackNumber,
        position: t.position,
        title: t.title,
        durationMs: t.durationMs,
      })));
    }

    if (logVinylNow) {
      await tx.insert(listenEvents).values({
        albumId: inserted.id,
        source: "vinyl",
        listenedAt: now,
        tracksPlayed: totalTracks,
        totalTracks,
        completionRatio: totalTracks ? 1 : null,
      });
    }

    await updateAlbumMetadataVector(tx, inserted.id);
    await queueListeningJobs(tx, inserted.id, true);
    const credits = await readCatalogCredits(tx, inserted.id);
    const artistName = (credits.get(inserted.id) ?? []).map((c) => c.artistName).join(", ");
    return {
      album: inserted,
      artistName,
      created: true,
      loggedSpin: logVinylNow,
      becamePendingReview: input.startMode === "pending_review",
    };
  });
}

export async function updateVinylTrackProgress(
  db: Database,
  albumId: string,
  input: { trackIds: string[]; completed: boolean },
) {
  const uniqueIds = [...new Set(input.trackIds)];
  if (!uniqueIds.length) throw new CmsError("Select at least one track.", 400);

  return db.transaction(async (tx) => {
    const [album] = await tx.select({
      id: albums.id,
      status: albums.status,
      totalTracks: albums.totalTracks,
    }).from(albums).where(eq(albums.id, albumId)).for("update");
    if (!album) throw new CmsError("Album not found.", 404);
    if (album.status !== "in_progress") {
      throw new CmsError("Track progress can only be updated while an album is in progress.", 409);
    }

    const catalog = await tx.select({
      id: tracks.id,
      spotifyId: tracks.spotifyId,
      discNumber: tracks.discNumber,
      trackNumber: tracks.trackNumber,
      durationMs: tracks.durationMs,
    }).from(tracks).where(eq(tracks.albumId, albumId))
      .orderBy(asc(tracks.discNumber), asc(tracks.trackNumber), asc(tracks.id));

    const byId = new Map(catalog.map((t) => [t.id, t]));
    const selected = uniqueIds.map((id) => {
      const found = byId.get(id);
      if (!found) throw new CmsError("Track does not belong to this album.", 400);
      return found;
    });

    const now = new Date();
    if (input.completed) {
      for (const track of selected) {
        const durationMs = track.durationMs && track.durationMs > 0 ? track.durationMs : 180_000;
        const key = vinylProgressKey(track);
        await tx.insert(inProgressTracks).values({
          albumId,
          trackSpotifyId: key,
          playedMs: durationMs,
          durationMs,
          editionTotalTracks: catalog.length,
          completed: true,
          updatedAt: now,
        }).onConflictDoUpdate({
          target: [inProgressTracks.albumId, inProgressTracks.trackSpotifyId],
          set: {
            playedMs: durationMs,
            durationMs,
            editionTotalTracks: catalog.length,
            completed: true,
            updatedAt: now,
          },
        });
      }
    } else {
      const keys = selected.flatMap((track) => {
        const result = [vinylProgressKey(track)];
        if (track.spotifyId) result.push(`track:${track.id}`);
        return result;
      });
      await tx.delete(inProgressTracks).where(and(
        eq(inProgressTracks.albumId, albumId),
        inArray(inProgressTracks.trackSpotifyId, keys),
      ));
    }

    await tx.update(albums).set({ lastListenedAt: now, updatedAt: now }).where(eq(albums.id, albumId));

    const tracked = await tx.select({
      trackSpotifyId: inProgressTracks.trackSpotifyId,
      completed: inProgressTracks.completed,
      durationMs: inProgressTracks.durationMs,
      playedMs: inProgressTracks.playedMs,
      editionTotalTracks: inProgressTracks.editionTotalTracks,
      updatedAt: inProgressTracks.updatedAt,
    }).from(inProgressTracks).where(eq(inProgressTracks.albumId, albumId));

    return albumProgress(
      tracked,
      Math.max(album.totalTracks ?? 0, catalog.length),
      catalog.map(({ id, spotifyId, discNumber, trackNumber }) => ({ id, spotifyId, discNumber, trackNumber })),
    );
  });
}

const scanningDraftTitle = "Scanning vinyl…";

export async function createVinylScanDraft(
  db: Database,
  rawBuffers: ReadonlyArray<Buffer>,
  storePhoto: typeof storeImage = storeImage,
) {
  if (!rawBuffers.length || rawBuffers.length > 4) {
    throw new CmsError("Provide between 1 and 4 vinyl sleeve photos.", 400);
  }

  const jpegBuffers: Buffer[] = [];
  const photoPaths: string[] = [];
  for (const raw of rawBuffers) {
    let jpeg: Buffer;
    try {
      jpeg = await sharp(raw)
        .rotate()
        .resize({ width: 1200, height: 1200, fit: "inside", withoutEnlargement: true })
        .jpeg({ quality: 84 })
        .toBuffer();
    } catch {
      throw new CmsError("One of the uploaded files is not a supported image.", 400);
    }
    const stored = await storePhoto(jpeg);
    if (!stored) throw new CmsError("Could not store uploaded sleeve photo.", 400);
    jpegBuffers.push(jpeg);
    photoPaths.push(stored.path);
  }

  const now = new Date();
  const scanState: VinylScanState = {
    status: "identifying",
    photoPaths,
    extracted: null,
    candidates: [],
    error: null,
    createdAt: now.toISOString(),
  };

  const album = await db.transaction(async (tx) => (
    claimSlug("vinyl-scan", "album", async (slug) => {
      const [row] = await tx.insert(albums).values({
        title: scanningDraftTitle,
        slug,
        status: "in_progress",
        hidden: true,
        coverPath: photoPaths[0] ?? null,
        lastListenedAt: now,
        providerMeta: {
          activeMedium: "vinyl",
          vinylPhotos: photoPaths,
          vinylScan: scanState,
        },
      }).onConflictDoNothing({ target: albums.slug }).returning({
        id: albums.id,
        title: albums.title,
        slug: albums.slug,
        status: albums.status,
      });
      return row;
    })
  ));

  return { album, jpegBuffers, photoPaths };
}

export async function runVinylScanIdentification(
  db: Database,
  albumId: string,
  buffers: ReadonlyArray<Buffer>,
  deps?: {
    identify?: (photos: ReadonlyArray<Buffer>) => Promise<VinylVisionExtraction>;
    findCandidates?: (extracted: VinylVisionExtraction) => Promise<DiscogsSearchCandidate[]>;
  },
) {
  try {
    const extracted = await (deps?.identify ?? identifyVinylFromImages)(buffers);
    const rawCandidates = await (deps?.findCandidates ?? findVinylCandidatesForExtraction)(extracted);
    const candidates = await attachCatalogMatches(db, rawCandidates);
    const detectedTitle = extracted.title
      ? [extracted.artist, extracted.title].filter(Boolean).join(" — ").slice(0, 500)
      : null;

    await db.transaction(async (tx) => {
      const [row] = await tx.select({
        id: albums.id,
        title: albums.title,
        providerMeta: albums.providerMeta,
      }).from(albums).where(eq(albums.id, albumId)).for("update");
      if (!row) return;
      const currentScan = parseVinylScanState(row.providerMeta);
      if (!currentScan) return;

      const nextScan: VinylScanState = {
        ...currentScan,
        status: "ready",
        extracted,
        candidates,
        error: null,
      };
      await tx.update(albums).set({
        ...(row.title === scanningDraftTitle && detectedTitle ? { title: detectedTitle } : {}),
        providerMeta: { ...row.providerMeta, vinylScan: nextScan },
        updatedAt: new Date(),
      }).where(eq(albums.id, albumId));
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not identify vinyl sleeve.";
    await db.transaction(async (tx) => {
      const [row] = await tx.select({
        id: albums.id,
        providerMeta: albums.providerMeta,
      }).from(albums).where(eq(albums.id, albumId)).for("update");
      if (!row) return;
      const currentScan = parseVinylScanState(row.providerMeta);
      if (!currentScan) return;
      const nextScan: VinylScanState = {
        ...currentScan,
        status: "error",
        error: message,
      };
      await tx.update(albums).set({
        providerMeta: { ...row.providerMeta, vinylScan: nextScan },
        updatedAt: new Date(),
      }).where(eq(albums.id, albumId));
    });
  }
}

export async function retryVinylScanFromStoredPhotos(
  db: Database,
  albumId: string,
  readPhoto: typeof readImage = readImage,
) {
  const [row] = await db.select({
    id: albums.id,
    providerMeta: albums.providerMeta,
  }).from(albums).where(eq(albums.id, albumId));
  if (!row) throw new CmsError("Album not found.", 404);
  const currentScan = parseVinylScanState(row.providerMeta);
  if (!currentScan || !currentScan.photoPaths.length) {
    throw new CmsError("No saved sleeve photos found for this album.", 400);
  }

  const buffers: Buffer[] = [];
  for (const path of currentScan.photoPaths) {
    const loaded = await readPhoto(path);
    if (loaded) buffers.push(loaded.bytes);
  }
  if (!buffers.length) {
    throw new CmsError("Saved sleeve photos could not be read from disk.", 404);
  }

  const nextScan: VinylScanState = {
    ...currentScan,
    status: "identifying",
    error: null,
  };
  await db.update(albums).set({
    providerMeta: { ...row.providerMeta, vinylScan: nextScan },
    updatedAt: new Date(),
  }).where(eq(albums.id, albumId));

  return {
    run: () => runVinylScanIdentification(db, albumId, buffers),
  };
}

export async function dismissVinylScan(db: Database, albumId: string) {
  const [row] = await db.select({ id: albums.id, providerMeta: albums.providerMeta })
    .from(albums).where(eq(albums.id, albumId));
  if (!row) throw new CmsError("Album not found.", 404);
  const photos = parseVinylPhotos(row.providerMeta);
  const nextMeta: Record<string, unknown> = { ...row.providerMeta };
  delete nextMeta.vinylScan;
  if (photos.length) nextMeta.vinylPhotos = photos;
  await db.update(albums).set({
    providerMeta: nextMeta,
    updatedAt: new Date(),
  }).where(eq(albums.id, albumId));
}

export async function addAlbumVinylPhotos(
  db: Database,
  albumId: string,
  rawBuffers: ReadonlyArray<Buffer>,
  storePhoto: typeof storeImage = storeImage,
) {
  if (!rawBuffers.length || rawBuffers.length > 4) {
    throw new CmsError("Upload between 1 and 4 vinyl photos at once.", 400);
  }
  const addedPaths: string[] = [];
  for (const raw of rawBuffers) {
    let jpeg: Buffer;
    try {
      jpeg = await sharp(raw)
        .rotate()
        .resize({ width: 1200, height: 1200, fit: "inside", withoutEnlargement: true })
        .jpeg({ quality: 84 })
        .toBuffer();
    } catch {
      throw new CmsError("One of the uploaded files is not a supported image.", 400);
    }
    const stored = await storePhoto(jpeg);
    if (!stored) throw new CmsError("Could not store uploaded photo.", 400);
    addedPaths.push(stored.path);
  }

  return db.transaction(async (tx) => {
    const [album] = await tx.select({ id: albums.id, providerMeta: albums.providerMeta })
      .from(albums).where(eq(albums.id, albumId)).for("update");
    if (!album) throw new CmsError("Album not found.", 404);
    const existing = parseVinylPhotos(album.providerMeta);
    const merged = [...new Set([...existing, ...addedPaths])].slice(0, 12);
    await tx.update(albums).set({
      providerMeta: { ...album.providerMeta, vinylPhotos: merged },
      updatedAt: new Date(),
    }).where(eq(albums.id, albumId));
    return merged;
  });
}

export async function removeAlbumVinylPhoto(db: Database, albumId: string, photoPath: string) {
  return db.transaction(async (tx) => {
    const [album] = await tx.select({ id: albums.id, providerMeta: albums.providerMeta })
      .from(albums).where(eq(albums.id, albumId)).for("update");
    if (!album) throw new CmsError("Album not found.", 404);
    const remaining = parseVinylPhotos(album.providerMeta).filter((p) => p !== photoPath);
    const nextMeta: Record<string, unknown> = { ...album.providerMeta };
    if (remaining.length) nextMeta.vinylPhotos = remaining;
    else delete nextMeta.vinylPhotos;
    await tx.update(albums).set({
      providerMeta: nextMeta,
      updatedAt: new Date(),
    }).where(eq(albums.id, albumId));
    return remaining;
  });
}

export async function applyVinylPressingToDraft(
  db: Database,
  input: {
    draftAlbumId: string;
    discogsId: string;
    existingAlbumId?: string | null;
    startMode: "in_progress" | "pending_review";
    release?: DiscogsReleaseDetail;
    downloadCover?: (url: string) => Promise<string>;
  },
) {
  const release = input.release ?? await getDiscogsRelease(input.discogsId);
  if (!release) throw new CmsError("Discogs release not found.", 404);

  // If user chose an already-existing catalog album, link onto it, transfer any snapped sleeve photos,
  // and delete the temporary scan draft.
  if (input.existingAlbumId && input.existingAlbumId !== input.draftAlbumId) {
    const [draftBefore] = await db.select({ providerMeta: albums.providerMeta })
      .from(albums).where(eq(albums.id, input.draftAlbumId));
    const draftPhotos = parseVinylPhotos(draftBefore?.providerMeta);

    const result = await startVinylTracking(db, {
      discogsId: input.discogsId,
      existingAlbumId: input.existingAlbumId,
      startMode: input.startMode,
      release,
      downloadCover: input.downloadCover,
    });
    await db.transaction(async (tx) => {
      if (draftPhotos.length) {
        const [target] = await tx.select({ id: albums.id, providerMeta: albums.providerMeta })
          .from(albums).where(eq(albums.id, input.existingAlbumId!)).for("update");
        if (target) {
          const merged = [...new Set([...parseVinylPhotos(target.providerMeta), ...draftPhotos])].slice(0, 12);
          await tx.update(albums).set({
            providerMeta: { ...target.providerMeta, vinylPhotos: merged },
            updatedAt: new Date(),
          }).where(eq(albums.id, target.id));
        }
      }
      const [draft] = await tx.select({ id: albums.id }).from(albums).where(eq(albums.id, input.draftAlbumId));
      if (draft) await deleteAlbumInTransaction(tx, input.draftAlbumId);
    });
    return {
      ...result,
      mergedIntoExisting: true,
    };
  }

  let storedCoverPath: string | null = null;
  if (release.coverUrl) {
    try {
      storedCoverPath = await (input.downloadCover ?? downloadImage)(release.coverUrl);
    } catch {
      storedCoverPath = null;
    }
  }

  const pressing: VinylPressingMeta = {
    discogsId: release.discogsId,
    label: release.recordLabel,
    catno: release.catno,
    country: release.country,
    year: release.releaseYear,
    format: release.formatSummary,
  };
  const now = new Date();

  return db.transaction(async (tx) => {
    const [draft] = await tx.select({
      id: albums.id,
      slug: albums.slug,
      coverPath: albums.coverPath,
      providerMeta: albums.providerMeta,
    }).from(albums).where(eq(albums.id, input.draftAlbumId)).for("update");
    if (!draft) throw new CmsError("Album not found.", 404);

    const totalMs = release.tracks.reduce((sum, t) => sum + (t.durationMs ?? 0), 0);
    const totalTracks = release.tracks.length || null;
    const lengthMs = totalMs > 0 ? totalMs : null;
    const avgTrackMs = lengthMs && totalTracks ? Math.round(lengthMs / totalTracks) : null;
    const logVinylNow = input.startMode === "pending_review";

    const preservedPhotos = parseVinylPhotos(draft.providerMeta);
    const nextMeta: Record<string, unknown> = { ...draft.providerMeta, vinylPressing: pressing };
    delete nextMeta.vinylScan;
    if (preservedPhotos.length) nextMeta.vinylPhotos = preservedPhotos;
    if (logVinylNow) delete nextMeta.activeMedium;
    else nextMeta.activeMedium = "vinyl";

    const shouldReslug = draft.slug === "vinyl-scan" || draft.slug.startsWith("vinyl-scan-");
    let nextSlug = draft.slug;
    if (shouldReslug) {
      nextSlug = await claimSlug(release.title, "album", async (candidate) => {
        const [conflict] = await tx.select({ id: albums.id }).from(albums).where(eq(albums.slug, candidate)).limit(1);
        return conflict ? undefined : candidate;
      });
    }

    const [updated] = await tx.update(albums).set({
      title: release.title,
      slug: nextSlug,
      releaseType: release.releaseType,
      status: input.startMode,
      hidden: false,
      releaseDate: release.releaseDate,
      releaseYear: release.releaseYear,
      originalReleaseYear: release.originalReleaseYear,
      recordLabel: release.recordLabel,
      discogsId: release.discogsId,
      totalTracks,
      lengthMs,
      avgTrackMs,
      coverPath: storedCoverPath ?? draft.coverPath,
      coverUrl: release.coverUrl,
      listenCount: logVinylNow ? sql`${albums.listenCount} + 1` : albums.listenCount,
      firstListenedAt: logVinylNow
        ? sql`coalesce(${albums.firstListenedAt}, ${now.toISOString()}::timestamptz)`
        : albums.firstListenedAt,
      lastListenedAt: now,
      providerMeta: nextMeta,
      updatedAt: now,
    }).where(eq(albums.id, draft.id)).returning({
      id: albums.id,
      title: albums.title,
      slug: albums.slug,
      status: albums.status,
      coverUrl: albums.coverUrl,
    });

    // Replace artists, genres, and tracks cleanly for the freshly applied pressing.
    await tx.delete(albumArtists).where(eq(albumArtists.albumId, draft.id));
    const linkedArtistIds = new Set<string>();
    for (const name of release.artists) {
      const artistId = await resolveArtist(tx, { name }, false);
      if (linkedArtistIds.has(artistId)) continue;
      await tx.insert(albumArtists).values({
        albumId: draft.id,
        artistId,
        position: linkedArtistIds.size,
        role: "primary",
      }).onConflictDoNothing();
      linkedArtistIds.add(artistId);
    }

    const linkedGenreIds = new Set<string>();
    for (const tag of release.genres.slice(0, 5)) {
      const genreId = await resolveDiscogsGenre(tx, tag.name);
      if (linkedGenreIds.has(genreId)) continue;
      await tx.insert(albumGenres).values({
        albumId: draft.id,
        genreId,
        weight: tag.weight,
        source: "discogs",
      }).onConflictDoNothing();
      linkedGenreIds.add(genreId);
    }

    await applyVinylPositionsToExistingTracks(tx, draft.id, release.tracks);

    if (logVinylNow) {
      await tx.insert(listenEvents).values({
        albumId: draft.id,
        source: "vinyl",
        listenedAt: now,
        tracksPlayed: totalTracks,
        totalTracks,
        completionRatio: totalTracks ? 1 : null,
      });
    }

    await updateAlbumMetadataVector(tx, draft.id);
    await queueListeningJobs(tx, draft.id, true);
    const credits = await readCatalogCredits(tx, draft.id);
    const artistName = (credits.get(draft.id) ?? []).map((c) => c.artistName).join(", ");
    return {
      album: updated,
      artistName,
      created: false,
      mergedIntoExisting: false,
      loggedSpin: logVinylNow,
      becamePendingReview: logVinylNow,
    };
  });
}
