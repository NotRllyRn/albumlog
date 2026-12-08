import argparse
import asyncio
import logging
from itertools import count
from math import isfinite
from threading import Event
from typing import TYPE_CHECKING
from uuid import UUID

import httpx
import psycopg
from psycopg.rows import dict_row

from .config import Settings
from .previews import AlbumCatalogs, PreviewCatalogUnavailable
from .stored_previews import BACKFILL_ALBUM_DELAY_SECONDS, BACKFILL_ALBUMS, LOGGED_ALBUM, LOGGED_STATUSES, save_album_previews

if TYPE_CHECKING:
    from .models import Models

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

# A newly imported logged album can be queued before enrichment has written its tracks.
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
        COALESCE({LOGGED_ALBUM}, false)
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
    (SELECT artists.name FROM album_artists
     JOIN artists ON artists.id = album_artists.artist_id
     WHERE album_artists.album_id = albums.id
     ORDER BY (album_artists.role = 'primary') DESC, album_artists.position, artists.id LIMIT 1),
    ''
) AS artist, nullif(albums.provider_meta->>'audioSourceUrl', '') AS audio_source_url
FROM albums WHERE albums.id = %s
"""

FETCH_TRACKS = """
SELECT title FROM tracks WHERE album_id = %s ORDER BY disc_number, track_number, id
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
                  updated_at = now()
WHERE id = %s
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
            saved = await save_album_previews(conn, client, self.settings, album_id, album["title"], album["artist"],
                                              catalogs, self._provider_cooldown_until)
            if saved:
                log.info("Saved %s previews for album %s", saved, album_id)

    def _embed(self, conn, job) -> None:
        payload = job["payload"]
        try:
            album_id = UUID(payload["albumId"])
        except (KeyError, TypeError, ValueError, AttributeError) as exc:
            raise ValueError("Expected payload.albumId to be an album UUID") from exc

        album = conn.execute(FETCH_ALBUM, (album_id,)).fetchone()
        if album is None:
            raise ValueError(f"Album {album_id} no longer exists")
        catalogs = {} if album["status"] in LOGGED_STATUSES and not album["hidden"] else None
        try:
            self._embed_album(conn, job, album_id, album, catalogs)
        finally:
            if catalogs is not None:
                try:
                    asyncio.run(self._save_previews(conn, album_id, album, catalogs))
                except (OSError, psycopg.Error):
                    log.exception("Could not store previews for album %s", album_id)

    def _embed_album(self, conn, job, album_id: UUID, album, catalogs: AlbumCatalogs | None) -> None:
        audio_source_url = album["audio_source_url"]
        if audio_source_url:
            from .previews import fetch_youtube_url

            clips = [asyncio.run(fetch_youtube_url(audio_source_url, self.settings))]
        else:
            tracks = [row["title"] for row in conn.execute(FETCH_TRACKS, (album_id,))]
            clips = asyncio.run(self._fetch_previews(album["title"], album["artist"], tracks, catalogs=catalogs))
            if not clips:
                raise ValueError("No usable audio was available from the configured providers")
        embedding = self.models.embed_album_with_genres(clips)
        vectors = [str(vector) for vector in embedding.vectors]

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
            conn.execute(SAVE_VECTORS, (*vectors, album_id))
            save_audio_genres(conn, album_id, embedding.genres)


async def backfill_previews(settings: Settings) -> None:
    cooldowns: dict[str, float] = {}
    with psycopg.connect(settings.database_url, autocommit=True, row_factory=dict_row, connect_timeout=5) as conn:
        ids = [row["id"] for row in conn.execute(BACKFILL_ALBUMS)]
        async with httpx.AsyncClient(timeout=15) as client:
            total = 0
            for index, album_id in enumerate(ids, start=1):
                album = conn.execute(FETCH_ALBUM, (album_id,)).fetchone()
                if album is None:
                    continue
                saved = await save_album_previews(conn, client, settings, album_id, album["title"], album["artist"],
                                                  {}, cooldowns)
                if saved is not None:
                    total += saved
                    log.info("Album %s/%s (%s): saved %s previews", index, len(ids), album_id, saved)
                    if index < len(ids):
                        await asyncio.sleep(BACKFILL_ALBUM_DELAY_SECONDS)
            log.info("Preview backfill complete: saved %s previews", total)


def main() -> None:
    parser = argparse.ArgumentParser(description="Compute audio embeddings for albumlog")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--once", action="store_true", help="Process all due jobs and exit")
    mode.add_argument("--backfill-previews", action="store_true", help="Save missing previews for logged albums and exit")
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

    from .models import Models

    models = Models(settings)
    worker = Worker(settings, models)
    if args.once:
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
