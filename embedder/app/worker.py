import argparse
import asyncio
from datetime import datetime, timezone
import json
import logging
import signal
import subprocess
from itertools import count
from math import isfinite
from pathlib import Path
from threading import Event
from typing import TYPE_CHECKING
from uuid import UUID

import httpx
import psycopg
from psycopg.rows import dict_row

from . import previews, stored_previews
from .config import Settings
from .previews import AlbumCatalogs, PreviewCatalogUnavailable
from .stored_previews import (
    BACKFILL_ALBUM_DELAY_SECONDS, BACKFILL_ALBUMS, LOGGED_ALBUM, PREVIEW_ALBUM, PREVIEW_STATUSES, Track,
)

if TYPE_CHECKING:
    from .models import AlbumEmbedding, Models

log = logging.getLogger(__name__)

MAX_ATTEMPTS = 3
RETRY_DELAY_SECONDS = 30

# A session lock survives the claim transaction and is released when the connection
# closes. Recover running jobs only after their original worker loses that lock.
RECOVER_JOBS = """
WITH abandoned AS (
    SELECT id FROM jobs
    WHERE type = 'embed_audio' AND status = 'running'
      AND pg_try_advisory_xact_lock(hashtextextended(id::text, 0))
    FOR UPDATE SKIP LOCKED
)
UPDATE jobs SET
    status = CASE WHEN attempts >= %(max_attempts)s
                  THEN 'failed'::job_status ELSE 'pending'::job_status END,
    last_error = 'Audio worker stopped before recording a result',
    run_after = now() + %(retry_delay)s * interval '1 second'
                        * power(2, greatest(attempts - 1, 0)),
    updated_at = now()
FROM abandoned WHERE jobs.id = abandoned.id
"""

# Enrichment can still be writing the track IDs needed by the audio job.
CLAIM_JOB = f"""
WITH next_job AS (
    SELECT jobs.id FROM jobs
    LEFT JOIN albums ON albums.id = CASE
        WHEN jobs.payload->>'albumId' ~* '^[0-9a-f]{{8}}(-[0-9a-f]{{4}}){{3}}-[0-9a-f]{{12}}$'
        THEN (jobs.payload->>'albumId')::uuid
    END
    WHERE jobs.type = 'embed_audio' AND jobs.status = 'pending'
      AND jobs.run_after <= now() AND jobs.attempts < %s
      AND NOT (
        COALESCE(({LOGGED_ALBUM}) OR albums.status = 'listen_to', false)
        AND NOT EXISTS (SELECT 1 FROM tracks WHERE tracks.album_id = albums.id)
        AND EXISTS (
            SELECT 1 FROM jobs AS enrichment WHERE enrichment.type = 'enrich_album'
              AND enrichment.status IN ('pending', 'running')
              AND enrichment.payload->>'albumId' = albums.id::text
        )
      )
    ORDER BY COALESCE(albums.status = 'listen_to', false), jobs.run_after, jobs.created_at, jobs.id
    LIMIT 1 FOR UPDATE OF jobs SKIP LOCKED
)
UPDATE jobs SET status = 'running', attempts = attempts + 1, updated_at = now()
FROM next_job WHERE jobs.id = next_job.id
RETURNING jobs.id, jobs.payload, jobs.attempts
"""

FETCH_ALBUM = """
SELECT albums.title, albums.status, albums.hidden, coalesce(
    (SELECT string_agg(artists.name, ', ' ORDER BY (album_artists.role = 'primary') DESC, album_artists.position, artists.id)
     FROM album_artists
     JOIN artists ON artists.id = album_artists.artist_id
     WHERE album_artists.album_id = albums.id),
    ''
) AS artist,
nullif(albums.provider_meta->>'audioSourceUrl', '') AS audio_source_url,
albums.provider_meta->'audioSourceTrackMap' AS audio_source_track_map
FROM albums WHERE albums.id = %s
"""

FETCH_TRACKS = """
SELECT id, title, disc_number, track_number, preview_url
FROM tracks WHERE album_id = %s ORDER BY disc_number, track_number, id
"""

MISSING_TRACK_VECTORS = "SELECT id FROM tracks WHERE album_id = %s AND effnet_vec IS NULL"
BACKFILL_TRACK_ALBUMS = f"""
SELECT id FROM albums WHERE {PREVIEW_ALBUM}
AND EXISTS (SELECT 1 FROM tracks WHERE tracks.album_id = albums.id AND tracks.effnet_vec IS NULL)
ORDER BY CASE WHEN albums.status = 'listen_to' THEN 1 ELSE 0 END, id
"""

LOCK_AUDIO_SOURCE = """
SELECT nullif(provider_meta->>'audioSourceUrl', '') AS audio_source_url
FROM albums WHERE id = %s FOR UPDATE
"""

COMPLETE_JOB = """
UPDATE jobs SET status = 'completed', last_error = NULL, updated_at = now()
WHERE id = %s AND attempts = %s AND status = 'running'
"""

SAVE_VECTORS = """
UPDATE albums SET effnet_vec = %s::vector, clap_vec = %s::vector,
                  audio_features = COALESCE(%s::jsonb, audio_features),
                  updated_at = now()
WHERE id = %s
"""

SAVE_TRACK_VECTORS = """
UPDATE tracks SET effnet_vec = %s::vector, clap_vec = %s::vector,
                  bpm = COALESCE(%s, bpm),
                  musical_key = COALESCE(%s, musical_key),
                  loudness_db = COALESCE(%s, loudness_db),
                  audio_features = COALESCE(%s::jsonb, audio_features)
WHERE id = %s AND album_id = %s AND title = %s AND disc_number = %s AND track_number = %s
"""

SAVE_MISSING_TRACK_VECTORS = SAVE_TRACK_VECTORS + "AND effnet_vec IS NULL"

BACKFILL_FEATURE_ALBUMS = f"""
SELECT id FROM albums WHERE {PREVIEW_ALBUM}
AND (
  (audio_features IS NULL AND effnet_vec IS NOT NULL)
  OR EXISTS (
    SELECT 1 FROM tracks
    WHERE tracks.album_id = albums.id
      AND tracks.preview_url IS NOT NULL
      AND tracks.audio_features IS NULL
  )
)
ORDER BY CASE WHEN albums.status = 'listen_to' THEN 1 ELSE 0 END, id
"""

FETCH_TRACKS_FOR_FEATURES = """
SELECT id, title, disc_number, track_number, preview_url, effnet_vec::text AS effnet_text
FROM tracks WHERE album_id = %s ORDER BY disc_number, track_number, id
"""

SAVE_TRACK_FEATURES = """
UPDATE tracks SET bpm = %s, musical_key = %s, loudness_db = %s, audio_features = %s::jsonb
WHERE id = %s AND album_id = %s
"""

SAVE_ALBUM_FEATURES = """
UPDATE albums SET audio_features = %s::jsonb WHERE id = %s
"""

GENRE_STATE = """
SELECT NOT COALESCE((locked_fields->>'genres')::boolean, false) AS unlocked,
       (SELECT count(*) FROM album_genres WHERE album_id = albums.id
        AND source IN ('musicbrainz', 'discogs', 'lastfm', 'discogs_effnet')) AS genre_count
FROM albums WHERE id = %s
"""

CANONICAL_GENRES = "SELECT value->'genres' AS names FROM app_settings WHERE key = 'canonical_genres'"

FIND_GENRE_NAME = "SELECT id FROM genres WHERE lower(name) = lower(%s) ORDER BY id LIMIT 1"
INSERT_GENRE = "INSERT INTO genres (slug, name) VALUES (%s, %s) ON CONFLICT (slug) DO NOTHING RETURNING id"
FIND_GENRE_SLUG = "SELECT id, name FROM genres WHERE slug = %s"

INSERT_ALBUM_GENRE = """
INSERT INTO album_genres (album_id, genre_id, weight, source)
VALUES (%s, %s, %s, 'discogs_effnet') ON CONFLICT (album_id, genre_id) DO NOTHING
"""

QUEUE_METADATA_VECTOR = """
INSERT INTO jobs (type, payload)
SELECT 'recompute_metadata_vec', jsonb_build_object('albumId', %(album_id)s::text)
WHERE NOT EXISTS (
    SELECT 1 FROM jobs WHERE type = 'recompute_metadata_vec'
      AND status = 'pending' AND payload->>'albumId' = %(album_id)s::text
)
"""

MAX_AUTO_GENRES = 5

FAIL_JOB = """
UPDATE jobs SET status = %s::job_status, last_error = %s,
                run_after = now() + %s * interval '1 second', updated_at = now()
WHERE id = %s AND attempts = %s AND status = 'running'
"""


def save_audio_genres(conn, album_id: UUID, predictions: list[tuple[str, float]]) -> None:
    from .models import MAX_AUDIO_GENRES, genre_key

    if not predictions:
        return
    state = conn.execute(GENRE_STATE, (album_id,)).fetchone()
    if not state["unlocked"] or state["genre_count"] >= MAX_AUTO_GENRES:
        return
    limit = min(MAX_AUDIO_GENRES, MAX_AUTO_GENRES - state["genre_count"])
    settings = conn.execute(CANONICAL_GENRES).fetchone()
    names = settings["names"] if settings else None
    canonical = {genre_key(name): name for name in names if isinstance(name, str)} if isinstance(names, list) else {}
    candidates = {}
    for style, score in predictions:
        key = genre_key(style)
        base_slug = key.replace(" ", "-")[:230].rstrip("-")
        if not base_slug or not isfinite(score):
            continue
        candidates.setdefault(key, (base_slug, canonical.get(key, style), score))

    resolved = {}
    for key, (base_slug, name, _) in sorted(candidates.items(), key=lambda item: (item[1][0], item[0])):
        genre = conn.execute(FIND_GENRE_NAME, (name,)).fetchone()
        if genre is None:
            for suffix in count(1):
                slug = base_slug if suffix == 1 else f"{base_slug}-{suffix}"
                genre = conn.execute(INSERT_GENRE, (slug, name)).fetchone()
                if genre is not None:
                    break
                genre = conn.execute(FIND_GENRE_SLUG, (slug,)).fetchone()
                if genre is not None and genre_key(genre["name"]) == key:
                    break
        resolved[key] = genre["id"]

    inserted = 0
    for key, (_, _, score) in candidates.items():
        inserted += conn.execute(INSERT_ALBUM_GENRE, (album_id, resolved[key], round(score, 4))).rowcount
        if inserted >= limit:
            break
    if inserted:
        conn.execute(QUEUE_METADATA_VECTOR, {"album_id": album_id})


def save_track_vectors(
    conn, album_id: UUID, tracks: list[Track], embedding: "AlbumEmbedding", *, only_missing: bool = False,
) -> int:
    sql = SAVE_MISSING_TRACK_VECTORS if only_missing else SAVE_TRACK_VECTORS
    saved = 0
    features = embedding.track_features
    for idx, (track, (effnet, clap)) in enumerate(zip(tracks, embedding.track_vectors, strict=True)):
        feat = features[idx] if idx < len(features) else None
        bpm = feat.get("bpm") if isinstance(feat, dict) else None
        musical_key = feat.get("musicalKey") if isinstance(feat, dict) else None
        loudness_db = feat.get("loudnessDb") if isinstance(feat, dict) else None
        feat_json = json.dumps(feat) if isinstance(feat, dict) and feat else None
        saved += conn.execute(sql, (
            str(effnet), str(clap), bpm, musical_key, loudness_db, feat_json,
            track.id, album_id, track.title, track.disc_number, track.track_number,
        )).rowcount
    return saved


class Worker:
    def __init__(self, settings: Settings, models: "Models"):
        self.settings = settings
        self.models = models
        self._wake = Event()
        self._stop = Event()
        self._provider_cooldown_until: dict[str, float] = {}

    def wake(self) -> None:
        self._wake.set()

    def stop(self) -> None:
        self._stop.set()
        self.wake()

    def run(self) -> None:
        while not self._stop.is_set():
            self._wake.clear()
            if self._stop.is_set():
                break
            try:
                if self.process_next():
                    continue
            except psycopg.Error:
                log.exception("Audio queue database operation failed")
            self._wake.wait(self.settings.poll_interval_seconds)

    def drain(self) -> None:
        while self.process_next():
            pass

    def process_next(self) -> bool:
        with psycopg.connect(
            self.settings.database_url, autocommit=True, row_factory=dict_row, connect_timeout=5,
        ) as conn:
            with conn.transaction():
                conn.execute(RECOVER_JOBS, {
                    "max_attempts": MAX_ATTEMPTS, "retry_delay": RETRY_DELAY_SECONDS,
                })
                job = conn.execute(CLAIM_JOB, (MAX_ATTEMPTS,)).fetchone()
                if job is None:
                    return False
                conn.execute(
                    "SELECT pg_advisory_lock(hashtextextended(%s, 0))", (str(job["id"]),),
                )

            try:
                self._embed(conn, job)
            except Exception as exc:
                terminal = job["attempts"] >= MAX_ATTEMPTS
                delay = 0 if terminal else RETRY_DELAY_SECONDS * 2 ** (job["attempts"] - 1)
                if not terminal and isinstance(exc, PreviewCatalogUnavailable):
                    delay = max(delay, exc.retry_after)
                error = f"{type(exc).__name__}: {exc}".replace(chr(0), "")[:2000]
                log.warning("Audio job %s attempt %s failed: %s", job["id"], job["attempts"], error)
                conn.execute(FAIL_JOB, (
                    "failed" if terminal else "pending", error, delay, job["id"], job["attempts"],
                ))
            return True

    async def _fetch_previews(
        self, title: str, artist: str | None, tracks: list[str], *, catalogs: AlbumCatalogs | None = None,
    ) -> list[bytes]:
        from .previews import fetch_previews

        async with httpx.AsyncClient(timeout=15) as client:
            return await fetch_previews(
                client, title, artist, tracks, self.settings.max_preview_tracks, settings=self.settings,
                provider_cooldown_until=self._provider_cooldown_until,
                album_catalogs=catalogs,
            )

    async def _save_previews(self, conn, album_id: UUID, album, catalogs: AlbumCatalogs) -> None:
        async with httpx.AsyncClient(timeout=15) as client:
            saved = await stored_previews.save_album_previews(
                conn, client, self.settings, album_id, album["title"], album["artist"],
                catalogs, self._provider_cooldown_until,
            )
            if saved:
                log.info("Saved %s previews for album %s", saved, album_id)

    async def _fetch_track_clips(
        self, conn, album_id: UUID, album, tracks: list[Track], catalogs: AlbumCatalogs,
    ) -> dict[Track, bytes]:
        directory = self.settings.previews_dir
        clips = await stored_previews.load_stored_clips(directory, tracks)
        store = album["status"] in PREVIEW_STATUSES and not album["hidden"]

        async def publish(track: Track, source: Path | None = None) -> None:
            try:
                await stored_previews.publish_preview(conn, album_id, track, directory, source)
            except (OSError, psycopg.Error, subprocess.SubprocessError, ValueError):
                log.exception("Could not store preview for track %s", track.id)

        if store:
            for track in clips:
                if track.preview_url != track.local_url:
                    await publish(track)

        async def decode(track: Track, source: Path) -> None:
            clips[track] = await previews.decode_audio(source)
            if store:
                await publish(track, source)

        missing = [track for track in tracks if track not in clips]
        if missing:
            async with httpx.AsyncClient(timeout=15) as client:
                await stored_previews.download_track_previews(
                    client, album["title"], album["artist"], tracks, missing,
                    catalogs, self._provider_cooldown_until, decode,
                )
        return clips

    def _embed(self, conn, job) -> None:
        payload = job["payload"]
        try:
            album_id = UUID(payload["albumId"])
        except (KeyError, TypeError, ValueError, AttributeError) as exc:
            raise ValueError("Expected payload.albumId to be an album UUID") from exc

        album = conn.execute(FETCH_ALBUM, (album_id,)).fetchone()
        if album is None:
            raise ValueError(f"Album {album_id} no longer exists")
        try:
            self._embed_album(conn, job, album_id, album)
        finally:
            if album["audio_source_url"] and album["status"] in PREVIEW_STATUSES and not album["hidden"]:
                try:
                    asyncio.run(self._save_previews(conn, album_id, album, {}))
                except (OSError, psycopg.Error):
                    log.exception("Could not store previews for album %s", album_id)

    def _embed_album(self, conn, job, album_id: UUID, album) -> None:
        audio_source_url = album["audio_source_url"]
        matched = []
        tracks = [Track(**row) for row in conn.execute(FETCH_TRACKS, (album_id,))]
        if audio_source_url:
            store = album["status"] in PREVIEW_STATUSES and not album["hidden"]
            directory = self.settings.previews_dir

            async def on_track_file(track: Track, source: Path) -> None:
                if store:
                    try:
                        await stored_previews.publish_preview(conn, album_id, track, directory, source)
                    except (OSError, psycopg.Error, subprocess.SubprocessError, ValueError):
                        log.exception("Could not store YouTube preview for track %s", track.id)

            clips, track_clips = asyncio.run(previews.fetch_youtube_source(
                audio_source_url,
                tracks,
                self.settings,
                on_track_file=on_track_file if store else None,
                track_map=album.get("audio_source_track_map"),
            ))
            if track_clips:
                matched = [track for track in tracks if track in track_clips]
                clips = [track_clips[track] for track in matched]
        else:
            catalogs: AlbumCatalogs = {}
            if tracks:
                track_clips = asyncio.run(self._fetch_track_clips(conn, album_id, album, tracks, catalogs))
                matched = [track for track in tracks if track in track_clips]
                clips = [track_clips[track] for track in matched]
            if not matched:
                clips = asyncio.run(self._fetch_previews(
                    album["title"], album["artist"], [track.title for track in tracks], catalogs=catalogs if tracks else None,
                ))
                if not clips:
                    raise ValueError("No usable audio was available from the configured providers")
        embedding = self.models.embed_album_with_genres(clips)

        with conn.transaction():
            current = conn.execute(LOCK_AUDIO_SOURCE, (album_id,)).fetchone()
            if current is None:
                raise ValueError(f"Album {album_id} was removed during embedding")
            # Check that this attempt still owns the job before saving the album.
            if conn.execute(COMPLETE_JOB, (job["id"], job["attempts"])).rowcount != 1:
                return
            # CMS may have queued a follow-up with a different source while this job ran.
            if current["audio_source_url"] != audio_source_url:
                return
            album_feat_json = json.dumps(embedding.audio_features) if embedding.audio_features else None
            conn.execute(SAVE_VECTORS, (*map(str, embedding.vectors), album_feat_json, album_id))
            if matched:
                save_track_vectors(conn, album_id, matched, embedding)
            save_audio_genres(conn, album_id, embedding.genres)

    def backfill_track_embeddings(self) -> None:
        with psycopg.connect(
            self.settings.database_url, autocommit=True, row_factory=dict_row, connect_timeout=5,
        ) as conn:
            ids = [row["id"] for row in conn.execute(BACKFILL_TRACK_ALBUMS)]
            total_saved = 0
            _report_backfill(conn, "track_embeddings", "running", 0, len(ids), "0 tracks embedded")
            try:
                for index, album_id in enumerate(ids, start=1):
                    saved = self._backfill_album_tracks(conn, album_id)
                    total_saved += saved
                    _report_backfill(
                        conn, "track_embeddings", "running", index, len(ids), f"{total_saved} tracks embedded",
                    )
                    log.info("Album %s/%s: saved %s track embeddings (%s)", index, len(ids), saved, album_id)
                _report_backfill(
                    conn, "track_embeddings", "completed", len(ids), len(ids), f"{total_saved} tracks embedded",
                )
            except KeyboardInterrupt:
                _report_backfill(
                    conn, "track_embeddings", "stopped", total_saved, len(ids), "interrupted",
                )
                raise

    def _backfill_album_tracks(self, conn, album_id: UUID) -> int:
        tracks = [Track(**row) for row in conn.execute(stored_previews.FETCH_TRACKS, (album_id,))]
        missing = {row["id"] for row in conn.execute(MISSING_TRACK_VECTORS, (album_id,))}
        if not any(track.id in missing for track in tracks):
            return 0
        clips = asyncio.run(stored_previews.load_stored_clips(self.settings.previews_dir, tracks))
        if not any(track.id in missing for track in clips):
            return 0

        embedding = self.models.embed_album_with_genres(list(clips.values()))
        with conn.transaction():
            if conn.execute(stored_previews.LOCK_ALBUM, (album_id,)).fetchone() is None:
                return 0
            saved = save_track_vectors(conn, album_id, list(clips), embedding, only_missing=True)
            if saved:
                album_feat_json = json.dumps(embedding.audio_features) if embedding.audio_features else None
                conn.execute(SAVE_VECTORS, (*map(str, embedding.vectors), album_feat_json, album_id))
            return saved


REPORT_BACKFILL = """
INSERT INTO app_settings (key, value, updated_at)
VALUES (%s, %s::jsonb, NOW())
ON CONFLICT (key) DO UPDATE
SET value = EXCLUDED.value, updated_at = NOW()
"""


def _report_backfill(
    conn, name: str, status: str, processed: int, total: int, detail: str = "",
) -> None:
    payload = {
        "name": name,
        "status": status,
        "processed": processed,
        "total": total,
        "detail": detail,
        "updatedAt": datetime.now(timezone.utc).isoformat(),
    }
    try:
        conn.execute(REPORT_BACKFILL, (f"backfill:{name}", json.dumps(payload)))
    except psycopg.Error:
        log.debug("Failed to report backfill heartbeat for %s", name, exc_info=True)


def _parse_pgvector(text: str | None):
    import numpy as np

    if not text:
        return None
    cleaned = text.strip()
    if cleaned.startswith("[") and cleaned.endswith("]"):
        cleaned = cleaned[1:-1]
    if not cleaned:
        return None
    arr = np.fromstring(cleaned, sep=",", dtype=np.float32)
    return arr if arr.size == 1280 else None


def backfill_audio_features(settings: Settings) -> None:
    """Compute BPM, musical key, loudness, and Essentia classifier heads from stored previews & EffNet vectors."""
    import numpy as np

    from .audio_features import EffNetClassifierHeads, aggregate_album_features, extract_dsp_features

    heads = EffNetClassifierHeads(settings)
    with psycopg.connect(settings.database_url, autocommit=True, row_factory=dict_row, connect_timeout=5) as conn:
        ids = [row["id"] for row in conn.execute(BACKFILL_FEATURE_ALBUMS)]
        total_tracks = 0
        _report_backfill(conn, "audio_features", "running", 0, len(ids), "0 tracks analyzed")
        try:
            for index, album_id in enumerate(ids, start=1):
                rows = list(conn.execute(FETCH_TRACKS_FOR_FEATURES, (album_id,)))
                track_feats: list[dict] = []
                updates: list[tuple] = []
                for row in rows:
                    track = Track(row["id"], row["title"], row["disc_number"], row["track_number"], row["preview_url"])
                    path = settings.previews_dir / track.filename
                    feat: dict = {}
                    if stored_previews._valid_file(path):
                        try:
                            pcm = asyncio.run(previews.decode_audio(path))
                            feat.update(extract_dsp_features(np.frombuffer(pcm, dtype="<f4")))
                        except Exception:
                            pass
                    vec = _parse_pgvector(row["effnet_text"])
                    if vec is not None:
                        feat.update(heads.predict(vec))
                    if feat:
                        track_feats.append(feat)
                        updates.append((
                            feat.get("bpm"),
                            feat.get("musicalKey"),
                            feat.get("loudnessDb"),
                            json.dumps(feat),
                            track.id,
                            album_id,
                        ))
                album_feat = aggregate_album_features(track_feats)
                if not album_feat:
                    alb_row = conn.execute("SELECT effnet_vec::text AS effnet_text FROM albums WHERE id = %s", (album_id,)).fetchone()
                    alb_vec = _parse_pgvector(alb_row["effnet_text"] if alb_row else None)
                    if alb_vec is not None:
                        album_feat = heads.predict(alb_vec) or None
                with conn.transaction():
                    for params in updates:
                        conn.execute(SAVE_TRACK_FEATURES, params)
                    if album_feat:
                        conn.execute(SAVE_ALBUM_FEATURES, (json.dumps(album_feat), album_id))
                total_tracks += len(updates)
                if index % 10 == 0 or index == len(ids):
                    _report_backfill(
                        conn, "audio_features", "running", index, len(ids), f"{total_tracks} tracks analyzed",
                    )
                if index % 50 == 0 or index == len(ids):
                    log.info("Audio features backfill %s/%s (%s tracks updated)", index, len(ids), len(updates))
            _report_backfill(
                conn, "audio_features", "completed", len(ids), len(ids), f"{total_tracks} tracks analyzed",
            )
        except KeyboardInterrupt:
            _report_backfill(conn, "audio_features", "stopped", total_tracks, len(ids), "interrupted")
            raise


async def backfill_previews(settings: Settings) -> None:
    cooldowns: dict[str, float] = {}
    with psycopg.connect(settings.database_url, autocommit=True, row_factory=dict_row, connect_timeout=5) as conn:
        ids = [row["id"] for row in conn.execute(BACKFILL_ALBUMS)]
        _report_backfill(conn, "previews", "running", 0, len(ids), "0 previews saved")
        async with httpx.AsyncClient(timeout=15) as client:
            total = 0
            try:
                for index, album_id in enumerate(ids, start=1):
                    album = conn.execute(FETCH_ALBUM, (album_id,)).fetchone()
                    if album is None:
                        continue
                    saved = await stored_previews.save_album_previews(
                        conn, client, settings, album_id, album["title"], album["artist"], {}, cooldowns,
                    )
                    if saved is not None:
                        total += saved
                        _report_backfill(conn, "previews", "running", index, len(ids), f"{total} previews saved")
                        log.info("Album %s/%s (%s): saved %s previews", index, len(ids), album_id, saved)
                        if index < len(ids):
                            await asyncio.sleep(BACKFILL_ALBUM_DELAY_SECONDS)
                _report_backfill(conn, "previews", "completed", len(ids), len(ids), f"{total} previews saved")
                log.info("Preview backfill complete: saved %s previews", total)
            except KeyboardInterrupt:
                _report_backfill(conn, "previews", "stopped", total, len(ids), "interrupted")
                raise


def _interrupt_backfill(_signum, _frame) -> None:
    raise KeyboardInterrupt


def main() -> None:
    parser = argparse.ArgumentParser(description="Compute audio embeddings for albumlog")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--once", action="store_true", help="Process all due jobs and exit")
    mode.add_argument("--backfill-previews", action="store_true", help="Save missing previews for logged albums and exit")
    mode.add_argument(
        "--backfill-track-embeddings", action="store_true",
        help="Embed stored track previews for logged albums and exit",
    )
    mode.add_argument(
        "--backfill-audio-features", action="store_true",
        help="Compute BPM, key, loudness, and Essentia classifier features from stored previews/vectors and exit",
    )
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO)
    try:
        settings = Settings.from_env()
    except ValueError as exc:
        parser.error(str(exc))
    settings.configure_process()

    if args.backfill_previews:
        asyncio.run(backfill_previews(settings))
        return
    if args.backfill_audio_features:
        backfill_audio_features(settings)
        return

    from .models import Models

    models = Models(settings)
    worker = Worker(settings, models)
    if args.backfill_track_embeddings:
        previous_sigterm = signal.signal(signal.SIGTERM, _interrupt_backfill)
        try:
            worker.backfill_track_embeddings()
        except KeyboardInterrupt:
            log.info("Track embedding backfill stopped")
        finally:
            signal.signal(signal.SIGTERM, previous_sigterm)
            models.close()
    elif args.once:
        try:
            worker.drain()
        finally:
            models.close()
    else:
        import uvicorn

        from .server import create_app

        uvicorn.run(create_app(settings, models, worker), host="0.0.0.0", port=settings.port)


if __name__ == "__main__":
    main()
