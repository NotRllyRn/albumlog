import asyncio
import logging
import os
import stat
import subprocess
from collections import Counter, defaultdict
from collections.abc import Awaitable, Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass
from pathlib import Path
from tempfile import TemporaryDirectory, mkstemp
from time import monotonic
from uuid import UUID

import httpx

from . import previews
from .config import Settings

log = logging.getLogger(__name__)

LOGGED_STATUSES = ("reviewed", "pending_review", "in_progress")
LOGGED_ALBUM = "albums.status IN ('reviewed', 'pending_review', 'in_progress') AND NOT albums.hidden"
PREVIEW_STATUSES = (*LOGGED_STATUSES, "listen_to")
PREVIEW_ALBUM = "albums.status IN ('reviewed', 'pending_review', 'in_progress', 'listen_to') AND NOT albums.hidden"
BACKFILL_ALBUMS = f"""
SELECT id FROM albums WHERE {PREVIEW_ALBUM}
AND EXISTS (SELECT 1 FROM tracks WHERE tracks.album_id = albums.id)
ORDER BY CASE WHEN albums.status = 'listen_to' THEN 1 ELSE 0 END, id
"""
FETCH_TRACKS = f"""
SELECT tracks.id, tracks.title, disc_number, track_number, preview_url
FROM tracks JOIN albums ON albums.id = tracks.album_id
WHERE albums.id = %s AND {PREVIEW_ALBUM}
ORDER BY disc_number, track_number, tracks.id
"""
LOCK_ALBUM = f"SELECT id FROM albums WHERE id = %s AND {PREVIEW_ALBUM} FOR UPDATE"
UPDATE_TRACK = """
UPDATE tracks SET preview_url = %s
WHERE id = %s AND album_id = %s AND title = %s AND disc_number = %s AND track_number = %s
"""
LOCK_KEY = "hashtextextended(%s, 1)"
BACKFILL_ALBUM_DELAY_SECONDS = 12


@dataclass(frozen=True)
class Track:
    id: UUID
    title: str
    disc_number: int
    track_number: int
    preview_url: str | None

    @property
    def filename(self) -> str:
        return f"{self.id}.webm"

    @property
    def local_url(self) -> str:
        return f"/api/previews/{self.filename}"


def _valid_file(path: Path) -> bool:
    try:
        info = path.lstat()
    except FileNotFoundError:
        return False
    return stat.S_ISREG(info.st_mode) and info.st_size > 0


async def load_stored_clips(directory: Path, tracks: list[Track]) -> dict[Track, bytes]:
    clips = {}
    for track in tracks:
        path = directory / track.filename
        try:
            if _valid_file(path):
                async with asyncio.timeout(30):
                    clips[track] = await previews.decode_audio(path)
        except (TimeoutError, OSError, subprocess.SubprocessError, ValueError) as exc:
            log.warning("Could not read stored preview for track %s (%s)", track.id, previews._error_detail(exc))
    return clips


@asynccontextmanager
async def _transcode(source: Path, directory: Path):
    fd, name = mkstemp(prefix=".preview-", suffix=".webm", dir=directory)
    os.close(fd)
    temp = Path(name)
    try:
        with source.open("rb") as audio:
            await previews._run_process(
                "ffmpeg", "-y", "-nostdin", "-v", "error", "-abort_on", "empty_output",
                "-threads", "1", "-filter_threads", "1",
                "-protocol_whitelist", "pipe", "-format_whitelist", "ogg,matroska,webm,mov,mp3,aac,wav",
                "-i", "pipe:0", "-map", "0:a:0", "-vn", "-t", str(previews.PREVIEW_SECONDS),
                "-c:a", "libopus", "-b:a", "48k", "-vbr", "on", "-application", "audio", "-f", "webm", name,
                stdin=audio, stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.PIPE,
            )
        if not _valid_file(temp):
            raise ValueError("Preview transcode produced an empty file")
        temp.chmod(0o644)
        yield temp
    finally:
        temp.unlink(missing_ok=True)


def _publish(conn, album_id: UUID, track: Track, target: Path, temporary: Path | None = None) -> bool:
    with conn.transaction():
        if conn.execute(LOCK_ALBUM, (album_id,)).fetchone() is None:
            return False
        if conn.execute(UPDATE_TRACK, (track.local_url, track.id, album_id, track.title,
                                      track.disc_number, track.track_number)).rowcount != 1:
            return False
        if temporary is not None and not _valid_file(target):
            temporary.replace(target)
        return True


async def publish_preview(conn, album_id: UUID, track: Track, directory: Path, source: Path | None = None) -> bool:
    target = directory / track.filename
    if source is None:
        return _publish(conn, album_id, track, target)
    directory.mkdir(parents=True, exist_ok=True)
    async with _transcode(source, directory) as temporary:
        return _publish(conn, album_id, track, target, temporary)


def _track_url(track: Track, names: Counter, by_title: dict[str, list[previews.CatalogTrack]]) -> str | None:
    key = previews._track_key(track.title)
    matches = by_title.get(key, [])
    positioned = [song for song in matches if (song.disc_number, song.track_number) ==
                  (track.disc_number, track.track_number)]
    if len(positioned) == 1:
        return positioned[0].url
    if len(matches) == 1 and names[key] == 1:
        return matches[0].url
    return None


async def download_track_previews(
    client: httpx.AsyncClient, title: str, artist: str, tracks: list[Track], missing_tracks: list[Track],
    catalogs: previews.AlbumCatalogs, cooldowns: dict[str, float],
    consume: Callable[[Track, Path], Awaitable[None]],
) -> None:
    if not missing_tracks:
        return
    missing = {track.id: track for track in missing_tracks}
    names = Counter(previews._track_key(track.title) for track in tracks)
    tried = set()
    itunes = previews._ITunesRequests(client)
    artist = previews._clean_query(artist or "")
    with TemporaryDirectory(prefix="albumlog-preview-source-") as workdir:
        source = Path(workdir) / "source"
        for provider, country, fetch, args in previews._album_stages(client, itunes, title, artist):
            if not missing:
                break
            if cooldowns.get(provider, 0) > monotonic():
                continue
            try:
                async with asyncio.timeout(previews.ALBUM_LOOKUP_SECONDS):
                    catalog = await previews._album_catalog(catalogs, provider, country, fetch, args)
                by_title = defaultdict(list)
                for song in catalog:
                    if isinstance(song.title, str) and previews._usable_preview_url(song.url):
                        by_title[previews._track_key(song.title)].append(song)
                for track in list(missing.values()):
                    url = _track_url(track, names, by_title)
                    if url is None or (track.id, url) in tried:
                        continue
                    tried.add((track.id, url))
                    try:
                        async with asyncio.timeout(30):
                            await previews._download(client, url, source)
                            await consume(track, source)
                        del missing[track.id]
                    except (TimeoutError, httpx.HTTPError, OSError, subprocess.SubprocessError, ValueError) as exc:
                        if previews._limits_provider(exc):
                            raise
                        log.warning("Could not process preview for track %s (%s)", track.id, previews._error_detail(exc))
            except (TimeoutError, httpx.HTTPError) as exc:
                if previews._limits_provider(exc):
                    delay = max(BACKFILL_ALBUM_DELAY_SECONDS, previews._retry_after(exc))
                    cooldowns[provider] = monotonic() + delay
                log.warning("Preview lookup at %s failed for %r (%s)", provider, title, previews._error_detail(exc))


async def save_album_previews(
    conn, client: httpx.AsyncClient, settings: Settings, album_id: UUID, title: str, artist: str,
    catalogs: previews.AlbumCatalogs, cooldowns: dict[str, float],
) -> int | None:
    """Return the number published, or None when no work was needed."""
    lock = conn.execute(f"SELECT pg_try_advisory_lock({LOCK_KEY}) AS acquired", (str(album_id),)).fetchone()
    if not lock["acquired"]:
        return None
    try:
        tracks = [Track(**row) for row in conn.execute(FETCH_TRACKS, (album_id,))]
        directory = settings.previews_dir
        missing = []
        published = 0
        for track in tracks:
            target = directory / track.filename
            if not _valid_file(target):
                missing.append(track)
            elif track.preview_url != track.local_url:
                published += _publish(conn, album_id, track, target)

        async def store(track: Track, source: Path) -> None:
            nonlocal published
            published += await publish_preview(conn, album_id, track, directory, source)

        await download_track_previews(client, title, artist, tracks, missing, catalogs, cooldowns, store)
        return published if missing else published or None
    finally:
        conn.execute(f"SELECT pg_advisory_unlock({LOCK_KEY})", (str(album_id),))
