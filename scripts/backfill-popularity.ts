import { and, asc, eq, isNull, sql } from "drizzle-orm";

import { getDatabase } from "@/db";
import { albumArtists, albums, artists, tracks } from "@/db/schema";
import * as deezer from "@/lib/enrichment/deezer";
import * as lastfm from "@/lib/enrichment/lastfm";

type Phase = "all" | "deezer" | "lastfm-albums" | "lastfm-tracks";

function parseArgs(argv: string[]) {
  let phase: Phase = "all";
  let limit = 0;
  let statusFilter: "all" | "listen_to" = "all";
  let force = false;
  for (const arg of argv) {
    if (arg.startsWith("--phase=")) {
      const value = arg.slice("--phase=".length) as Phase;
      if (["all", "deezer", "lastfm-albums", "lastfm-tracks"].includes(value)) phase = value;
    } else if (arg.startsWith("--limit=")) {
      limit = Math.max(0, Number.parseInt(arg.slice("--limit=".length), 10) || 0);
    } else if (arg.startsWith("--status=")) {
      const value = arg.slice("--status=".length);
      if (value === "listen_to" || value === "all") statusFilter = value;
    } else if (arg === "--force") {
      force = true;
    }
  }
  return { phase, limit, statusFilter, force };
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withBackoff<T>(fn: () => Promise<T>, label: string): Promise<T | null> {
  let delay = 2_000;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      return await fn();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (attempt === 4) {
        console.warn(`[warn] ${label} failed after 4 attempts: ${message}`);
        return null;
      }
      console.warn(`[backoff] ${label} attempt ${attempt} (${message}), sleeping ${delay}ms`);
      await sleep(delay);
      delay = Math.min(30_000, delay * 2);
    }
  }
  return null;
}

async function loadAlbumsWithArtist(
  whereClause: ReturnType<typeof sql>,
  limit: number,
) {
  const { db } = getDatabase();
  const limitSql = limit > 0 ? sql`limit ${limit}` : sql``;
  const { rows } = await db.execute<{
    id: string;
    title: string;
    status: string;
    artist_name: string;
    locked_fields: Record<string, boolean> | null;
  }>(sql`
    select
      a.id,
      a.title,
      a.status,
      a.locked_fields,
      (
        select ar.name
        from ${albumArtists} aa
        inner join ${artists} ar on ar.id = aa.artist_id
        where aa.album_id = a.id
        order by aa.position asc, ar.id asc
        limit 1
      ) as artist_name
    from ${albums} a
    where ${whereClause}
    order by
      case when a.status = 'listen_to' then 0 else 1 end asc,
      coalesce(a.lastfm_listeners, a.lastfm_playcount, 0) desc,
      a.created_at desc,
      a.id asc
    ${limitSql}
  `);
  return rows.filter((row) => Boolean(row.artist_name));
}

async function runDeezerPhase(statusFilter: "all" | "listen_to", limit: number, force: boolean) {
  const { db } = getDatabase();
  const statusCond = statusFilter === "listen_to" ? sql`a.status = 'listen_to'` : sql`true`;
  const uncheckedCond = force
    ? sql`true`
    : sql`(a.provider_meta->>'deezerPopularityCheckedAt') is null`;
  const missingCond = sql`(
    a.deezer_fans is null
    or exists (select 1 from ${tracks} t where t.album_id = a.id and t.deezer_rank is null)
  )`;

  const candidates = await loadAlbumsWithArtist(sql`${statusCond} and ${uncheckedCond} and ${missingCond}`, limit);
  console.log(`[deezer] starting backfill for ${candidates.length} albums`);

  let matchedAlbums = 0;
  let updatedTracks = 0;
  const nowIso = () => new Date().toISOString();

  for (let i = 0; i < candidates.length; i++) {
    const album = candidates[i];
    const info = await withBackoff(
      () => deezer.getAlbumPopularity(album.artist_name, album.title),
      `deezer ${album.artist_name} - ${album.title}`,
    );

    const albumTracks = await db.select({
      id: tracks.id, title: tracks.title, discNumber: tracks.discNumber,
      trackNumber: tracks.trackNumber, deezerRank: tracks.deezerRank,
    }).from(tracks).where(eq(tracks.albumId, album.id)).orderBy(asc(tracks.discNumber), asc(tracks.trackNumber));

    await db.transaction(async (tx) => {
      const updates: Record<string, unknown> = {
        providerMeta: sql`jsonb_set(coalesce(${albums.providerMeta}, '{}'::jsonb), '{deezerPopularityCheckedAt}', to_jsonb(${nowIso()}::text), true)`,
        updatedAt: new Date(),
      };
      if (info?.deezerFans !== undefined) {
        updates.deezerFans = info.deezerFans;
        matchedAlbums++;
      }
      await tx.update(albums).set(updates).where(eq(albums.id, album.id));

      if (info?.tracks.length && albumTracks.length) {
        const ranks = deezer.matchDeezerTrackRanks(albumTracks, info.tracks);
        for (const track of albumTracks) {
          const rank = ranks.get(track.id);
          if (rank !== undefined && rank !== track.deezerRank) {
            await tx.update(tracks).set({ deezerRank: rank }).where(eq(tracks.id, track.id));
            updatedTracks++;
          }
        }
      }
    });

    if ((i + 1) % 25 === 0 || i + 1 === candidates.length) {
      console.log(`[deezer] ${i + 1}/${candidates.length} albums processed (matched=${matchedAlbums}, tracks=${updatedTracks})`);
    }
    await sleep(180);
  }
}

async function runLastfmAlbumPhase(statusFilter: "all" | "listen_to", limit: number, force: boolean) {
  if (!process.env.LASTFM_API_KEY) {
    console.warn("[lastfm-albums] LASTFM_API_KEY not set, skipping.");
    return;
  }
  const { db } = getDatabase();
  const statusCond = statusFilter === "listen_to" ? sql`a.status = 'listen_to'` : sql`true`;
  const uncheckedCond = force
    ? sql`true`
    : sql`(a.provider_meta->>'lastfmPopularityCheckedAt') is null`;
  const missingCond = sql`(a.lastfm_listeners is null or a.lastfm_playcount is null)`;

  const candidates = await loadAlbumsWithArtist(sql`${statusCond} and ${uncheckedCond} and ${missingCond}`, limit);
  console.log(`[lastfm-albums] starting backfill for ${candidates.length} albums`);

  let matched = 0;
  for (let i = 0; i < candidates.length; i++) {
    const album = candidates[i];
    const info = await withBackoff(
      () => lastfm.getAlbumInfo(album.artist_name, album.title),
      `lastfm-album ${album.artist_name} - ${album.title}`,
    );

    const locked = album.locked_fields?.lastfmPlaycount === true;
    const updates: Record<string, unknown> = {
      providerMeta: sql`jsonb_set(coalesce(${albums.providerMeta}, '{}'::jsonb), '{lastfmPopularityCheckedAt}', to_jsonb(${new Date().toISOString()}::text), true)`,
      updatedAt: new Date(),
    };
    if (!locked && info) {
      if (info.lastfmListeners !== undefined) updates.lastfmListeners = info.lastfmListeners;
      if (info.lastfmPlaycount !== undefined) updates.lastfmPlaycount = info.lastfmPlaycount;
      if (info.lastfmListeners !== undefined || info.lastfmPlaycount !== undefined) matched++;
    }
    await db.update(albums).set(updates).where(eq(albums.id, album.id));

    if ((i + 1) % 25 === 0 || i + 1 === candidates.length) {
      console.log(`[lastfm-albums] ${i + 1}/${candidates.length} albums processed (matched=${matched})`);
    }
    await sleep(280);
  }
}

async function runLastfmTrackPhase(statusFilter: "all" | "listen_to", limit: number) {
  if (!process.env.LASTFM_API_KEY) {
    console.warn("[lastfm-tracks] LASTFM_API_KEY not set, skipping.");
    return;
  }
  const { db } = getDatabase();
  const statusCond = statusFilter === "listen_to" ? sql`a.status = 'listen_to'` : sql`true`;
  const limitSql = limit > 0 ? sql`limit ${limit}` : sql``;

  const { rows: candidates } = await db.execute<{
    track_id: string;
    track_title: string;
    artist_name: string;
  }>(sql`
    select
      t.id as track_id,
      t.title as track_title,
      (
        select ar.name
        from ${albumArtists} aa
        inner join ${artists} ar on ar.id = aa.artist_id
        where aa.album_id = a.id
        order by aa.position asc, ar.id asc
        limit 1
      ) as artist_name
    from ${tracks} t
    inner join ${albums} a on a.id = t.album_id
    where ${statusCond}
      and ${and(isNull(tracks.lastfmListeners), isNull(tracks.lastfmPlaycount))}
    order by
      case when a.status = 'listen_to' then 0 else 1 end asc,
      coalesce(a.lastfm_listeners, a.lastfm_playcount, 0) desc,
      a.id asc,
      t.disc_number asc,
      t.track_number asc
    ${limitSql}
  `);

  const valid = candidates.filter((row) => Boolean(row.artist_name));
  console.log(`[lastfm-tracks] starting backfill for ${valid.length} tracks`);

  let matched = 0;
  for (let i = 0; i < valid.length; i++) {
    const row = valid[i];
    const info = await withBackoff(
      () => lastfm.getTrackInfo(row.artist_name, row.track_title),
      `lastfm-track ${row.artist_name} - ${row.track_title}`,
    );

    if (info && (info.lastfmListeners !== undefined || info.lastfmPlaycount !== undefined)) {
      await db.update(tracks).set({
        ...(info.lastfmListeners !== undefined ? { lastfmListeners: info.lastfmListeners } : {}),
        ...(info.lastfmPlaycount !== undefined ? { lastfmPlaycount: info.lastfmPlaycount } : {}),
      }).where(eq(tracks.id, row.track_id));
      matched++;
    }

    if ((i + 1) % 100 === 0 || i + 1 === valid.length) {
      console.log(`[lastfm-tracks] ${i + 1}/${valid.length} tracks processed (matched=${matched})`);
    }
    await sleep(280);
  }
}

async function main() {
  const { phase, limit, statusFilter, force } = parseArgs(process.argv.slice(2));
  console.log(`[backfill-popularity] phase=${phase} status=${statusFilter} limit=${limit || "all"} force=${force}`);

  if (phase === "all" || phase === "deezer") {
    await runDeezerPhase(statusFilter, limit, force);
  }
  if (phase === "all" || phase === "lastfm-albums") {
    await runLastfmAlbumPhase(statusFilter, limit, force);
  }
  if (phase === "all" || phase === "lastfm-tracks") {
    await runLastfmTrackPhase(statusFilter, limit);
  }

  console.log("[backfill-popularity] done.");
  await getDatabase().pool.end();
}

main().catch(async (error) => {
  console.error("[backfill-popularity] fatal:", error);
  try {
    await getDatabase().pool.end();
  } catch {
    // ignore
  }
  process.exit(1);
});
