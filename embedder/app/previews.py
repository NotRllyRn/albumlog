import asyncio
import json
import logging
import subprocess
import unicodedata
from collections.abc import AsyncIterator
from contextlib import suppress
from math import isfinite
from pathlib import Path
from struct import iter_unpack
from tempfile import TemporaryDirectory

import httpx

log = logging.getLogger(__name__)

SAMPLE_RATE = 48_000
PREVIEW_SECONDS = 30
MAX_PREVIEW_BYTES = 8 * 1024 * 1024
MAX_CATALOG_BYTES = 2 * 1024 * 1024
MAX_DEEZER_PAGES = 5
MAX_ATTEMPTS_PER_PROVIDER = 10
ALBUM_LOOKUP_SECONDS = 20
ITUNES = "https://itunes.apple.com"
DEEZER = "https://api.deezer.com"
PREVIEW_DOMAINS = ("itunes.apple.com", "mzstatic.com", "dzcdn.net", "deezer.com")
IDENTITY_ENCODING = {"Accept-Encoding": "identity"}


def select_tracks(tracks: list[str], limit: int) -> list[str]:
    """Include the first and last tracks and space the others between them."""
    if len(tracks) <= limit:
        return tracks
    if limit == 1:
        return [tracks[len(tracks) // 2]]
    return [tracks[round(i * (len(tracks) - 1) / (limit - 1))] for i in range(limit)]


def _key(name: str) -> str:
    return " ".join(unicodedata.normalize("NFKC", name).casefold().split())


def _matches(name: str, expected: str) -> bool:
    return _key(name) == _key(expected)


async def _bounded_body(response: httpx.Response, limit: int, label: str) -> AsyncIterator[bytes]:
    response.raise_for_status()
    if response.headers.get("content-encoding", "identity").lower() != "identity":
        raise ValueError(f"{label} uses an unexpected content encoding")
    if int(response.headers.get("content-length", 0)) > limit:
        raise ValueError(f"{label} exceeds the download limit")
    size = 0
    async for chunk in response.aiter_bytes():
        size += len(chunk)
        if size > limit:
            raise ValueError(f"{label} exceeds the download limit")
        yield chunk


async def _json(client: httpx.AsyncClient, url: str, **params) -> dict:
    body = bytearray()
    async with client.stream("GET", url, params=params, headers=IDENTITY_ENCODING) as response:
        async for chunk in _bounded_body(response, MAX_CATALOG_BYTES, "Preview catalog"):
            body.extend(chunk)
    payload = json.loads(body)
    if not isinstance(payload, dict) or "error" in payload:
        raise ValueError("Preview provider returned an error")
    return payload


async def _itunes_tracks(client: httpx.AsyncClient, title: str, artist: str) -> list[tuple[str, str]]:
    results = (await _json(
        client, f"{ITUNES}/search", term=f"{artist} {title}".strip(),
        entity="album", country="US", limit=25,
    ))["results"]
    for release in results:
        if not _matches(release.get("collectionName", ""), title):
            continue
        if artist and not _matches(release.get("artistName", ""), artist):
            continue
        songs = (await _json(
            client, f"{ITUNES}/lookup", id=release["collectionId"], entity="song", country="US",
        ))["results"]
        songs = sorted(
            (song for song in songs if song.get("kind") == "song"),
            key=lambda song: (song.get("discNumber", 1), song.get("trackNumber", 0)),
        )
        return [(song["trackName"], song.get("previewUrl", "")) for song in songs]
    return []


async def _deezer_tracks(client: httpx.AsyncClient, title: str, artist: str) -> list[tuple[str, str]]:
    results = (await _json(
        client, f"{DEEZER}/search/album", q=f"{artist} {title}".strip(), limit=25,
    ))["data"]
    for release in results:
        if not _matches(release["title"], title):
            continue
        if artist and not _matches(release["artist"]["name"], artist):
            continue
        tracks = []
        for _ in range(MAX_DEEZER_PAGES):
            page = await _json(
                client, f"{DEEZER}/album/{int(release['id'])}/tracks",
                limit=100, index=len(tracks),
            )
            tracks.extend((song["title"], song.get("preview", "")) for song in page["data"])
            total = page.get("total")
            if not page["data"] or (isinstance(total, int) and len(tracks) >= total):
                break
        return tracks
    return []


async def _catalog(fetch, client: httpx.AsyncClient, title: str, artist: str) -> list[tuple[str, str]]:
    try:
        return await fetch(client, title, artist)
    except (httpx.HTTPError, AttributeError, KeyError, TypeError, ValueError) as exc:
        log.warning("Preview provider %s failed: %s", fetch.__name__, exc)
        return []


def _usable_preview_url(url: object) -> bool:
    if not isinstance(url, str):
        return False
    try:
        parts = httpx.URL(url)
        host = parts.host
        return (
            parts.scheme == "https"
            and not parts.userinfo
            and parts.port in (None, 443)
            and any(host == domain or host.endswith("." + domain) for domain in PREVIEW_DOMAINS)
        )
    except httpx.InvalidURL:
        return False


async def _download(client: httpx.AsyncClient, url: str, path: Path) -> None:
    if not _usable_preview_url(url):
        raise ValueError("Unexpected preview URL")
    async with client.stream("GET", url, headers=IDENTITY_ENCODING, follow_redirects=False) as response:
        with path.open("wb") as clip:
            async for chunk in _bounded_body(response, MAX_PREVIEW_BYTES, "Preview"):
                clip.write(chunk)


async def _decode(path: Path) -> bytes:
    process = await asyncio.create_subprocess_exec(
        "ffmpeg", "-nostdin", "-v", "error", "-threads", "1", "-filter_threads", "1",
        "-protocol_whitelist", "file,pipe", "-format_whitelist", "mov,mp3,aac,wav",
        "-i", str(path), "-map", "0:a:0", "-t", str(PREVIEW_SECONDS),
        "-ac", "1", "-ar", str(SAMPLE_RATE), "-f", "f32le", "pipe:1",
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
    )
    try:
        stdout, stderr = await process.communicate()
    finally:
        if process.returncode is None:
            with suppress(ProcessLookupError):
                process.kill()
            await process.communicate()
    if process.returncode:
        raise subprocess.CalledProcessError(process.returncode, "ffmpeg", stderr=stderr)
    if (
        not stdout
        or len(stdout) % 4
        or any(not isfinite(sample) for (sample,) in iter_unpack("<f", stdout))
    ):
        raise ValueError("Preview has no usable audio")
    return stdout


async def fetch_previews(
    client: httpx.AsyncClient, title: str, artist: str, tracks: list[str], limit: int,
) -> list[bytes]:
    clips = []
    seen_urls = set()
    sampled = set()
    if limit <= 0:
        return clips

    try:
        async with asyncio.timeout(ALBUM_LOOKUP_SECONDS):
            with TemporaryDirectory(prefix="albumlog-previews-") as directory:
                path = Path(directory) / "preview"
                for fetch in (_itunes_tracks, _deezer_tracks):
                    catalog = await _catalog(fetch, client, title, artist)
                    urls = {
                        _key(name): url for name, url in catalog
                        if isinstance(name, str) and _usable_preview_url(url)
                    }
                    ordered = dict.fromkeys(map(_key, tracks)) if tracks else urls
                    candidates = [track for track in ordered if track in urls and track not in sampled]
                    selected = select_tracks(candidates, limit - len(clips))
                    attempts = 0
                    for track in selected + [track for track in candidates if track not in selected]:
                        if attempts >= MAX_ATTEMPTS_PER_PROVIDER:
                            break
                        url = urls[track]
                        if url in seen_urls:
                            continue
                        seen_urls.add(url)
                        attempts += 1
                        try:
                            await _download(client, url, path)
                            clips.append(await _decode(path))
                            sampled.add(track)
                            if len(clips) == limit:
                                return clips
                        except (httpx.HTTPError, OSError, subprocess.SubprocessError, ValueError) as exc:
                            log.warning("Could not read preview for %r (%s)", track, type(exc).__name__)
                        finally:
                            path.unlink(missing_ok=True)
    except TimeoutError:
        log.warning("Preview lookup timed out for %r by %r", title, artist)
    return clips
