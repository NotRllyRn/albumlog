import asyncio
import json
import logging
import re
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

_EDITION_KEYWORDS = (
    r"deluxe|super\s+deluxe|expanded|extended|remaster(?:ed)?|anniversary|"
    r"collector'?s?|special|bonus(?:\s+tracks?)?|explicit|clean|standard|"
    r"edition|version|complete|legacy|reissue|mono|stereo|explicit\s+version|"
    r"original\s+motion\s+picture\s+soundtrack|soundtrack"
)
_TRAILING_BRACKET_EDITION_RE = re.compile(
    rf"\s*[\(\[]\s*(?:(?:\d{{4}}\s+)?(?:{_EDITION_KEYWORDS})[^\)\]]*|\d{{4}}\s+remaster[^\)\]]*)\s*[\)\]]\s*$",
    re.IGNORECASE,
)
_TRAILING_DASH_EDITION_RE = re.compile(
    rf"\s*[-–—]\s*(?:(?:\d{{4}}\s+)?(?:{_EDITION_KEYWORDS}).*|\d{{4}}\s+remaster.*)\s*$",
    re.IGNORECASE,
)
_FEAT_RE = re.compile(r"\s*[\(\[]\s*(?:feat\.?|ft\.?|featuring)\s+[^\)\]]+[\)\]]", re.IGNORECASE)
_ARTIST_SPLIT_RE = re.compile(r"\s*(?:&|/|;|\band\b|\bfeat\.?\b|\bft\.?\b|\bfeaturing\b|\bwith\b)\s*", re.IGNORECASE)
_PUNCT_RE = re.compile(r"[^\w\s]+", re.UNICODE)
_APOSTROPHE_RE = re.compile(r"['’‘`´]")


def select_tracks(tracks: list[str], limit: int) -> list[str]:
    """Include the first and last tracks and space the others between them."""
    if len(tracks) <= limit:
        return tracks
    if limit == 1:
        return [tracks[len(tracks) // 2]]
    return [tracks[round(i * (len(tracks) - 1) / (limit - 1))] for i in range(limit)]


def _clean_query(name: str) -> str:
    text = unicodedata.normalize("NFKC", name)
    text = text.replace("\u2019", "'").replace("\u2018", "'").replace("\u201c", '"').replace("\u201d", '"')
    text = text.replace("\u2013", "-").replace("\u2014", "-")
    return " ".join(text.split())


def _key(name: str) -> str:
    cleaned = _clean_query(name)
    decomposed = unicodedata.normalize("NFKD", cleaned)
    stripped = "".join(ch for ch in decomposed if unicodedata.category(ch) != "Mn")
    folded = stripped.casefold()
    folded = _APOSTROPHE_RE.sub("", folded)
    folded = folded.replace("&", " and ")
    folded = _PUNCT_RE.sub(" ", folded)
    normalized = " ".join(folded.split())
    return normalized or " ".join(cleaned.casefold().split())


def _base_title(title: str) -> str:
    text = _clean_query(title)
    while True:
        updated = _TRAILING_BRACKET_EDITION_RE.sub("", text).strip()
        updated = _TRAILING_DASH_EDITION_RE.sub("", updated).strip()
        if not updated or updated == text:
            break
        text = updated
    return text


def _track_key(name: str) -> str:
    return _key(_base_title(_FEAT_RE.sub("", _clean_query(name))))


def _title_match_rank(candidate: str, expected: str) -> int:
    """Return 2 for exact normalized match, 1 for base-title match, 0 for no match."""
    if _key(candidate) == _key(expected):
        return 2
    cand_base = _key(_base_title(candidate))
    exp_base = _key(_base_title(expected))
    if cand_base and exp_base and cand_base == exp_base:
        return 1
    return 0


def _strip_leading_the(key: str) -> str:
    return key[4:] if key.startswith("the ") and len(key) > 4 else key


def _artist_parts(name: str) -> set[str]:
    cleaned = _clean_query(name)
    parts = {_key(cleaned)}
    for chunk in _ARTIST_SPLIT_RE.split(cleaned):
        key = _key(chunk)
        if key:
            parts.add(key)
    expanded = set(parts)
    for part in parts:
        expanded.add(_strip_leading_the(part))
    return {part for part in expanded if part}


def _artist_matches(candidate: str, expected: str) -> bool:
    if not expected:
        return True
    cand_key = _key(candidate)
    exp_key = _key(expected)
    if cand_key == exp_key or _strip_leading_the(cand_key) == _strip_leading_the(exp_key):
        return True
    cand_parts = _artist_parts(candidate)
    exp_parts = _artist_parts(expected)
    return bool(cand_parts & exp_parts)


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


def _search_queries(title: str, artist: str) -> list[str]:
    clean_artist = _clean_query(artist)
    clean_title = _clean_query(title)
    base = _base_title(title)
    queries = [f"{clean_artist} {clean_title}".strip()]
    if base and _key(base) != _key(clean_title):
        queries.append(f"{clean_artist} {base}".strip())
    return list(dict.fromkeys(q for q in queries if q))


def _pick_best_release(results: list[dict], title_field: str, get_artist, title: str, artist: str) -> dict | None:
    best = None
    best_rank = 0
    for release in results:
        rank = _title_match_rank(release.get(title_field, ""), title)
        if not rank:
            continue
        if artist and not _artist_matches(get_artist(release), artist):
            continue
        if rank > best_rank:
            best = release
            best_rank = rank
            if rank == 2:
                break
    return best


async def _itunes_tracks(client: httpx.AsyncClient, title: str, artist: str) -> list[tuple[str, str]]:
    for query in _search_queries(title, artist):
        results = (await _json(
            client, f"{ITUNES}/search", term=query,
            entity="album", country="US", limit=25,
        ))["results"]
        release = _pick_best_release(
            results, "collectionName", lambda r: r.get("artistName", ""), title, artist,
        )
        if not release:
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
    for query in _search_queries(title, artist):
        results = (await _json(
            client, f"{DEEZER}/search/album", q=query, limit=25,
        ))["data"]
        release = _pick_best_release(
            results, "title", lambda r: (r.get("artist") or {}).get("name", ""), title, artist,
        )
        if not release:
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
                    urls = {}
                    for name, url in catalog:
                        if not isinstance(name, str) or not _usable_preview_url(url):
                            continue
                        urls.setdefault(_track_key(name), url)
                    if tracks:
                        ordered = dict.fromkeys(_track_key(track) for track in tracks)
                        matched = [track for track in ordered if track in urls and track not in sampled]
                        unmatched = [track for track in urls if track not in ordered and track not in sampled]
                        candidates = matched + unmatched
                    else:
                        candidates = [track for track in urls if track not in sampled]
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
