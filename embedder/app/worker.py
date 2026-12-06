import argparse
import asyncio
import logging
from threading import Event
from typing import TYPE_CHECKING
from uuid import UUID

import httpx
import psycopg
from psycopg.rows import dict_row

from .config import Settings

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

CLAIM_JOB = """
WITH next_job AS (
    SELECT id FROM jobs
    WHERE type = 'embed_audio' AND status = 'pending'
      AND run_after <= now() AND attempts < %s
    ORDER BY run_after, created_at, id
    LIMIT 1 FOR UPDATE SKIP LOCKED
)
UPDATE jobs SET status = 'running', attempts = attempts + 1, updated_at = now()
FROM next_job WHERE jobs.id = next_job.id
RETURNING jobs.id, jobs.payload, jobs.attempts
"""

FETCH_ALBUM = """
SELECT albums.title, coalesce(
    (SELECT artists.name FROM album_artists
     JOIN artists ON artists.id = album_artists.artist_id
     WHERE album_artists.album_id = albums.id
     ORDER BY album_artists.position, artists.id LIMIT 1),
    ''
) AS artist
FROM albums WHERE albums.id = %s
"""

FETCH_TRACKS = """
SELECT title FROM tracks WHERE album_id = %s ORDER BY disc_number, track_number, id
"""

COMPLETE_JOB = """
UPDATE jobs SET status = 'completed', last_error = NULL, updated_at = now()
WHERE id = %s AND attempts = %s AND status = 'running'
"""

SAVE_VECTORS = """
UPDATE albums SET effnet_vec = %s::vector, clap_vec = %s::vector, mert_vec = %s::vector,
                  updated_at = now()
WHERE id = %s
"""

FAIL_JOB = """
UPDATE jobs SET status = %s::job_status, last_error = %s,
                run_after = now() + %s * interval '1 second', updated_at = now()
WHERE id = %s AND attempts = %s AND status = 'running'
"""


class Worker:
    def __init__(self, settings: Settings, models: "Models"):
        self.settings = settings
        self.models = models
        self._wake = Event()
        self._stop = Event()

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
                error = f"{type(exc).__name__}: {exc}".replace(chr(0), "")[:2000]
                log.warning("Audio job %s attempt %s failed: %s", job["id"], job["attempts"], error)
                conn.execute(FAIL_JOB, (
                    "failed" if terminal else "pending", error, delay, job["id"], job["attempts"],
                ))
            return True

    async def _fetch_previews(self, title: str, artist: str, tracks: list[str]) -> list[bytes]:
        from .previews import fetch_previews

        async with httpx.AsyncClient(timeout=15) as client:
            return await fetch_previews(client, title, artist, tracks, self.settings.max_preview_tracks)

    def _embed(self, conn, job) -> None:
        payload = job["payload"]
        try:
            album_id = UUID(payload["albumId"])
        except (KeyError, TypeError, ValueError, AttributeError) as exc:
            raise ValueError("Expected payload.albumId to be an album UUID") from exc

        album = conn.execute(FETCH_ALBUM, (album_id,)).fetchone()
        if album is None:
            raise ValueError(f"Album {album_id} no longer exists")
        tracks = [row["title"] for row in conn.execute(FETCH_TRACKS, (album_id,))]
        clips = asyncio.run(self._fetch_previews(album["title"], album["artist"], tracks))
        if not clips:
            raise ValueError("No usable iTunes or Deezer previews were available")
        vectors = [str(vector) for vector in self.models.embed_album(clips)]

        with conn.transaction():
            # Check that this attempt still owns the job before saving the album.
            if conn.execute(COMPLETE_JOB, (job["id"], job["attempts"])).rowcount != 1:
                return
            if conn.execute(SAVE_VECTORS, (*vectors, album_id)).rowcount != 1:
                raise ValueError(f"Album {album_id} was removed during embedding")


def main() -> None:
    parser = argparse.ArgumentParser(description="Compute audio embeddings for albumlog")
    parser.add_argument("--once", action="store_true", help="Process all due jobs and exit")
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO)
    try:
        settings = Settings.from_env()
    except ValueError as exc:
        parser.error(str(exc))
    settings.configure_process()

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
