import asyncio
import json
import logging
import os
import re
import signal
import subprocess
import unicodedata
from collections.abc import AsyncIterator
from contextlib import suppress
from email.utils import parsedate_to_datetime
from math import ceil, isfinite
from pathlib import Path
from struct import iter_unpack
from tempfile import TemporaryDirectory
from time import monotonic, time
from typing import NamedTuple

import httpx

from .config import Settings

log = logging.getLogger(__name__)

SAMPLE_RATE = 48_000
PREVIEW_SECONDS = 30
MAX_PREVIEW_BYTES = 8 * 1024 * 1024
MAX_CATALOG_BYTES = 2 * 1024 * 1024
MAX_DEEZER_PAGES = 5
MAX_ATTEMPTS_PER_PROVIDER = 10
ALBUM_LOOKUP_SECONDS = 20
MAX_ITUNES_SONG_SEARCHES = 5
ITUNES_REQUEST_INTERVAL_SECONDS = 0.25
ITUNES = "https://itunes.apple.com"
DEEZER = "https://api.deezer.com"
PREVIEW_DOMAINS = ("itunes.apple.com", "mzstatic.com", "dzcdn.net", "deezer.com")
IDENTITY_ENCODING = {"Accept-Encoding": "identity"}


class Song(NamedTuple):
    title: object
    artist: object
    album: object
    url: object


class CatalogTrack(NamedTuple):
    title: str
    url: str
    disc_number: int | None
    track_number: int | None


AlbumCatalogs = dict[tuple[str, str | None], list[CatalogTrack]]


class PreviewCatalogUnavailable(RuntimeError):
    def __init__(self, retry_after: int, detail: str = ""):
        message = "Preview providers temporarily unavailable"
        super().__init__(f"{message} ({detail})" if detail else message)
        self.retry_after = retry_after

_EDITION_KEYWORDS = (
    r"deluxe|super\s+deluxe|expanded|extended|remaster(?:ed)?|anniversary|"
    r"collector'?s?|special|bonus(?:\s+tracks?)?|explicit|clean|standard|"
    r"edition|version|complete|legacy|reissue|mono|stereo|explicit\s+version|"
    r"original\s+motion\s+picture\s+soundtrack|soundtrack|the\s+ost|ost|"
    r"with\s+commentary|commentary|album"
)
_TRAILING_BRACKET_EDITION_RE = re.compile(
    rf"\s*[\(\[]\s*(?:(?:\d{{4}}\s+)?(?:{_EDITION_KEYWORDS})[^\)\]]*|single|ep)\s*[\)\]]\s*$",
    re.IGNORECASE,
)
_TRAILING_DASH_EDITION_RE = re.compile(
    rf"\s*[-–—]\s*(?:(?:\d{{4}}\s+)?(?:{_EDITION_KEYWORDS}).*|single|ep)\s*$",
    re.IGNORECASE,
)
_FEAT_RE = re.compile(r"\s*[\(\[]\s*(?:feat\.?|ft\.?|featuring)\s+([^\)\]]+)[\)\]]", re.IGNORECASE)
_ARTIST_SPLIT_RE = re.compile(r"\s*(?:,|&|/|;|\band\b(?!\s+the\b)|\bfeat\.?\b|\bft\.?\b|\bfeaturing\b|\bwith\b)\s*", re.IGNORECASE)
_APOSTROPHE_RE = re.compile(r"['’‘`´]")
_GENERIC_RELEASE_RE = re.compile(
    r"\b(?:collection|ultimate|anthology|essentials|greatest|best of|complete|gold|platinum|definitive|hits|"
    r"live|unplugged|self titled)\b",
)
_GENERIC_TRACK_RE = re.compile(r"(?:intro|outro|interlude|untitled|track|instrumental|theme)(?: \d+)?$")
_YOUTUBE_VARIANT_RE = re.compile(
    r"\b(?:karaoke|instrumental|nightcore|slowed|sped up|reverb|8d(?: audio)?|reaction|tutorial|live)\b",
)
_YOUTUBE_COVER_RE = re.compile(
    r"\b(?:(?:piano|guitar|acoustic|vocal|drum|bass|violin) cover|cover by|cover)\b",
)
_LIVE_RECORDING_RE = re.compile(
    r"\blive\s+(?:at|in|from|on|album|recording|version|performance)\b|"
    r"(?:^|[-\[(])\s*live(?:\s+\d{4})?\s*(?:[\])]|$)",
    re.IGNORECASE,
)
_YOUTUBE_LABEL_RE = re.compile(
    r"(?:\s*[\[(]\s*|\s+(?:[-|]\s*)?)(?:official(?: music)? (?:audio|video)|audio|lyrics?(?: video)?|visuali[sz]er)"
    r"\s*[\])]?\s*$", re.IGNORECASE,
)
_YOUTUBE_ID_RE = re.compile(r"[A-Za-z0-9_-]{11}")
_YOUTUBE_PLAYLIST_ID_RE = re.compile(r"[A-Za-z0-9_-]{12,64}")
_YOUTUBE_URL_RE = re.compile(r"https://(?:www\.youtube\.com/watch\?v=|youtu\.be/)([A-Za-z0-9_-]{11})")
_YOUTUBE_PLAYLIST_URL_RE = re.compile(r"https://(?:(?:www|music)\.)?youtube\.com/playlist\?list=([A-Za-z0-9_-]{12,64})")
YOUTUBE_SINGLE_MAX_SECONDS = 360  # 6 minutes
YOUTUBE_SLICE_COUNT = 5
YOUTUBE_PLAYLIST_SEARCH_LIMIT = 3
YOUTUBE_MAX_PLAYLIST_ITEMS = 40
_YOUTUBE_TITLE_SEPARATOR_RE = re.compile(r"\s+[-|]\s+|:\s+")
_BILINGUAL_TITLE_RE = re.compile(r"(.+?)\s*\(([^()]+)\)")
_CJK_PREFIXES = ("CJK ", "HIRAGANA ", "KATAKANA ", "HANGUL ", "BOPOMOFO ", "IDEOGRAPHIC ")
_YOUTUBE_COMMAND = ("yt-dlp", "--no-config", "--no-warnings", "--quiet", "--socket-timeout", "15")


def select_tracks(tracks: list[str], limit: int) -> list[str]:
    """Include the first and last tracks and space the others between them."""
    if len(tracks) <= limit:
        return tracks
    if limit == 1:
        return [tracks[len(tracks) // 2]]
    return [tracks[round(i * (len(tracks) - 1) / (limit - 1))] for i in range(limit)]


def _clean_query(name: str) -> str:
    text = unicodedata.normalize("NFKC", "".join(ch for ch in name if unicodedata.category(ch) != "Cf"))
    text = text.replace("\u2019", "'").replace("\u2018", "'").replace("\u201c", '"').replace("\u201d", '"')
    text = text.replace("\u2013", "-").replace("\u2014", "-")
    return " ".join(text.split())


def _key(name: str) -> str:
    cleaned = _clean_query(name)
    decomposed = unicodedata.normalize("NFKD", cleaned)
    stripped = []
    latin = False
    for ch in decomposed:
        if unicodedata.category(ch) == "Mn":
            if latin:
                continue
        else:
            latin = unicodedata.name(ch, "").startswith("LATIN ")
        stripped.append(ch)
    folded = unicodedata.normalize("NFC", "".join(stripped).casefold())
    folded = _APOSTROPHE_RE.sub("", folded)
    folded = folded.replace("&", " and ")
    folded = "".join(
        ch if ch.isalnum() or ch == "_" or unicodedata.category(ch).startswith("M") else " "
        for ch in folded
    )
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


def _track_title(name: str) -> str:
    return _base_title(_FEAT_RE.sub("", _clean_query(name)))


def _track_key(name: str) -> str:
    return _key(_track_title(name))


def _letter_script(ch: str) -> str | None:
    if not unicodedata.category(ch).startswith("L"):
        return None
    name = unicodedata.name(ch, "")
    if name.startswith("LATIN "):
        return "latin"
    if name.startswith(_CJK_PREFIXES):
        return "cjk"
    return "other"


def _bilingual_parts(base_title: str) -> tuple[str, ...]:
    match = _BILINGUAL_TITLE_RE.fullmatch(base_title)
    if not match:
        return ()
    main, alternate = (part.strip() for part in match.groups())
    alternate_key = _key(alternate)
    if (_LIVE_RECORDING_RE.search(f"({alternate})") or _YOUTUBE_LABEL_RE.search(f" ({alternate})")
            or _YOUTUBE_VARIANT_RE.fullmatch(alternate_key) or _YOUTUBE_COVER_RE.fullmatch(alternate_key)):
        return ()
    main_scripts = set(filter(None, map(_letter_script, main)))
    alternate_scripts = set(filter(None, map(_letter_script, alternate)))
    if (main_scripts == {"latin"} and alternate_scripts and "latin" not in alternate_scripts
            or alternate_scripts == {"latin"} and main_scripts and "latin" not in main_scripts):
        return main, alternate
    return ()


def _title_match_rank(candidate: str, expected: str) -> int:
    """Return 2 for exact normalized match, 1 for an edition or bilingual match, 0 otherwise."""
    candidate_key = _key(candidate)
    if candidate_key and candidate_key == _key(expected):
        return 2
    cand_base, exp_base = _base_title(candidate), _base_title(expected)
    cand_key, exp_key = _key(cand_base), _key(exp_base)
    return int(bool(cand_key and exp_key and (
        cand_key == exp_key
        or any(cand_key == _key(part) for part in _bilingual_parts(exp_base))
        or any(exp_key == _key(part) for part in _bilingual_parts(cand_base))
    )))


def _strip_leading_the(key: str) -> str:
    return key[4:] if key.startswith("the ") and len(key) > 4 else key


def _artist_parts(name: str) -> set[str]:
    cleaned = _clean_query(name)
    parts = {_key(cleaned)}
    for chunk in _ARTIST_SPLIT_RE.split(cleaned):
        parts.add(_key(chunk))
        start = 0
        previous_script = None
        for index, ch in enumerate(chunk):
            script = _letter_script(ch)
            if {script, previous_script} == {"cjk", "latin"}:
                parts.add(_key(chunk[start:index]))
                start = index
            if script:
                previous_script = script
        parts.add(_key(chunk[start:]))
    expanded = set(parts)
    for part in parts:
        expanded.add(_strip_leading_the(part))
    return {part for part in expanded if part}


def _within_one_edit(a: str, b: str) -> bool:
    if a == b:
        return True
    if min(len(a), len(b)) < 6 or abs(len(a) - len(b)) > 1:
        return False
    if len(a) == len(b):
        return sum(x != y for x, y in zip(a, b)) == 1
    short, long = (a, b) if len(a) < len(b) else (b, a)
    i = j = diffs = 0
    while i < len(short) and j < len(long):
        if short[i] == long[j]:
            i += 1
            j += 1
        else:
            diffs += 1
            if diffs > 1:
                return False
            j += 1
    return True


def _scripts(text: str) -> set[str]:
    return {script for ch in text if (script := _letter_script(ch))}


def _artist_matches(candidate: str, expected: str) -> bool:
    if not expected:
        return True
    cand_key = _key(candidate)
    exp_key = _key(expected)
    if cand_key == exp_key or _strip_leading_the(cand_key) == _strip_leading_the(exp_key):
        return True
    cand_parts = _artist_parts(candidate)
    exp_parts = _artist_parts(expected)
    if cand_parts & exp_parts:
        return True
    return any(_within_one_edit(cp, ep) for cp in cand_parts for ep in exp_parts)


def _distinctive_track(key: str) -> bool:
    return (" " in key or len(key) >= 7) and not _GENERIC_TRACK_RE.fullmatch(key)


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


class _ITunesRequests:
    def __init__(self, client: httpx.AsyncClient):
        self.client = client
        self.next_request_at = 0.0
        self.song_queries: set[tuple[str, str]] = set()

    async def request(self, endpoint: str, **params) -> dict:
        loop = asyncio.get_running_loop()
        delay = self.next_request_at - loop.time()
        if delay > 0:
            await asyncio.sleep(delay)
        try:
            return await _json(self.client, f"{ITUNES}/{endpoint}", **params)
        finally:
            self.next_request_at = loop.time() + ITUNES_REQUEST_INTERVAL_SECONDS


def _transient(exc: Exception) -> bool:
    if isinstance(exc, httpx.HTTPStatusError):
        status = exc.response.status_code
        return status == 429 or 500 <= status < 600
    return isinstance(exc, (TimeoutError, httpx.TransportError))


def _error_detail(exc: Exception) -> str:
    if isinstance(exc, httpx.HTTPStatusError):
        return f"HTTP {exc.response.status_code}"
    return type(exc).__name__


def _retry_after(exc: Exception) -> int:
    if not isinstance(exc, httpx.HTTPStatusError):
        return 0
    header = exc.response.headers.get("Retry-After", "").strip()
    if header.isascii() and header.isdigit() and len(header) <= 10:
        return int(header)
    with suppress(ValueError, TypeError, OverflowError):
        return max(0, ceil(parsedate_to_datetime(header).timestamp() - time()))
    return 0


def _limits_provider(exc: Exception) -> bool:
    return isinstance(exc, httpx.HTTPStatusError) and (
        exc.response.status_code == 429
        or (exc.response.status_code == 503 and "Retry-After" in exc.response.headers)
    )


def _search_queries(title: str, artist: str) -> list[str]:
    clean_artist = _clean_query(artist)
    clean_title = _clean_query(title)
    base = _base_title(title)
    artist_chunks = [part.strip() for part in clean_artist.split(",") if part.strip()]
    prefixes = [artist_chunks[0]] if artist_chunks else [""]
    if len(artist_chunks) > 1:
        prefixes.extend(artist_chunks[1:3])
    queries: list[str] = []
    for prefix in prefixes:
        queries.append(f"{prefix} {clean_title}".strip())
        if base and _key(base) != _key(clean_title):
            queries.append(f"{prefix} {base}".strip())
        queries.extend(f"{prefix} {part}".strip() for part in _bilingual_parts(base))
    title_scripts = _scripts(base or clean_title)
    artist_scripts = _scripts(clean_artist)
    # Cross-script releases (e.g. Latin artist + Cyrillic/CJK title) often index under native-script artist.
    if base and title_scripts and artist_scripts and not (title_scripts & artist_scripts):
        queries.append(base)
    return list(dict.fromkeys(q for q in queries if q))


def _release_artist_compatible(credit: object, title: str, artist: str, rank: int) -> bool:
    if not artist:
        return True
    if not isinstance(credit, str) or not credit.strip():
        return False
    if _artist_matches(credit, artist):
        return True
    title_key = _key(_base_title(title))
    if not title_key or _GENERIC_RELEASE_RE.search(title_key):
        return False
    # Compilations (e.g. label-credited on Spotify, "Various Artists" on Deezer/iTunes) on exact distinctive title.
    if _key(credit) == "various artists" and rank >= 2 and len(title_key) >= 8:
        return True
    # Cross-script artist transliteration (e.g. Valery Meladze <-> Валерий Меладзе, Kino <-> Кино, Masiwei <-> 马思唯)
    # on an exact non-Latin or long distinctive album title.
    cand_scripts = _scripts(credit)
    exp_scripts = _scripts(artist)
    title_scripts = _scripts(title)
    if (
        rank >= 2
        and cand_scripts
        and exp_scripts
        and not (cand_scripts & exp_scripts)
        and (("latin" not in title_scripts and len(title_key) >= 4) or len(title_key) >= 8)
    ):
        return True
    return False


def _pick_best_release(results: list[dict], title_field: str, get_artist, title: str, artist: str) -> dict | None:
    best = None
    best_rank = 0
    for release in results:
        name = release.get(title_field)
        if not isinstance(name, str):
            continue
        rank = _title_match_rank(name, title)
        if not rank:
            continue
        credit = get_artist(release)
        if not _release_artist_compatible(credit, title, artist, rank):
            continue
        if rank > best_rank:
            best = release
            best_rank = rank
            if rank == 2:
                break
    return best


async def _itunes_tracks(itunes: _ITunesRequests, title: str, artist: str, country: str) -> list[CatalogTrack]:
    seen_releases = set()
    for query in _search_queries(title, artist):
        results = (await itunes.request(
            "search", term=query,
            entity="album", country=country, limit=25,
        ))["results"]
        release = _pick_best_release(
            results, "collectionName", lambda r: r.get("artistName", ""), title, artist,
        )
        if not release or release["collectionId"] in seen_releases:
            continue
        seen_releases.add(release["collectionId"])
        songs = (await itunes.request(
            "lookup", id=release["collectionId"], entity="song", country=country,
        ))["results"]
        usable = sorted(
            (song for song in songs if song.get("kind") == "song"
             and isinstance(song.get("trackName"), str) and _usable_preview_url(song.get("previewUrl"))),
            key=lambda song: (song.get("discNumber", 1), song.get("trackNumber", 0)),
        )
        if usable:
            return [CatalogTrack(song["trackName"], song["previewUrl"], song.get("discNumber", 1),
                                 song.get("trackNumber")) for song in usable]
    return []


async def _deezer_tracks(client: httpx.AsyncClient, title: str, artist: str) -> list[CatalogTrack]:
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
            tracks.extend(CatalogTrack(song["title"], song.get("preview", ""), song.get("disk_number", 1),
                                       song.get("track_position")) for song in page["data"])
            total = page.get("total")
            if not page["data"] or (isinstance(total, int) and len(tracks) >= total):
                break
        return tracks
    return []


async def _catalog(fetch, *args) -> list:
    try:
        return await fetch(*args)
    except (httpx.HTTPError, AttributeError, KeyError, TypeError, ValueError) as exc:
        if _transient(exc):
            raise
        log.warning("Preview provider %s failed: %s", fetch.__name__, exc)
        return []


def _album_stages(client: httpx.AsyncClient, itunes: _ITunesRequests, title: str, artist: str):
    return (
        (ITUNES, "US", _itunes_tracks, (itunes, title, artist, "US")),
        (ITUNES, "JP", _itunes_tracks, (itunes, title, artist, "JP")),
        (DEEZER, None, _deezer_tracks, (client, title, artist)),
    )


async def _album_catalog(catalogs: AlbumCatalogs, provider: str, country: str | None, fetch, args) -> list[CatalogTrack]:
    key = provider, country
    if key not in catalogs:
        catalogs[key] = await _catalog(fetch, *args)
    return catalogs[key]


async def _itunes_songs(itunes: _ITunesRequests, query: str, country: str) -> list[Song]:
    query_key = (country, _key(query))
    if query_key in itunes.song_queries or len(itunes.song_queries) >= MAX_ITUNES_SONG_SEARCHES:
        return []
    itunes.song_queries.add(query_key)
    results = (await itunes.request(
        "search", term=query, entity="song", country=country, limit=25,
    ))["results"]
    return [
        Song(song.get("trackName"), song.get("artistName"), song.get("collectionName"), song.get("previewUrl"))
        for song in results if song.get("kind") == "song"
    ]


async def _deezer_songs(client: httpx.AsyncClient, query: str) -> list[Song]:
    tracks = (await _json(client, f"{DEEZER}/search/track", q=query, limit=25))["data"]
    return [Song(song.get("title"), (song.get("artist") or {}).get("name"),
                 (song.get("album") or {}).get("title"), song.get("preview")) for song in tracks]


def _song_matches(song: Song, title: str, artist: str | None, track: str) -> bool:
    if not isinstance(song.title, str) or not _title_match_rank(_track_title(song.title), _track_title(track)):
        return False
    various_artists = isinstance(song.artist, str) and _key(song.artist) == "various artists"
    if artist and not various_artists:
        credits = (song.artist, *_FEAT_RE.findall(_clean_query(song.title)))
        return any(isinstance(credit, str) and _artist_matches(credit, artist) for credit in credits)
    album_key = _key(_base_title(title))
    if not isinstance(song.album, str) or not album_key or album_key == _key(artist or ""):
        return False
    if any(_GENERIC_RELEASE_RE.search(_key(name)) for name in (title, song.album)):
        return False
    return _title_match_rank(song.album, title) >= (2 if artist else 1)


async def _song_urls(
    client: httpx.AsyncClient, itunes: _ITunesRequests, provider: str, title: str, artist: str, track: str,
) -> AsyncIterator[str]:
    album = _base_title(title)
    base_track = _track_title(track)
    if not _key(base_track):
        return
    queries = dict.fromkeys(
        f"{prefix} {name}".strip()
        for name in (track, *_bilingual_parts(base_track))
        for prefix in (artist or album, album)
    )
    countries = ("US", "JP") if provider == ITUNES else (None,)
    for query in queries:
        for country in countries:
            songs = await (
                _catalog(_itunes_songs, itunes, query, country) if country
                else _catalog(_deezer_songs, client, query)
            )
            for song in songs:
                if _song_matches(song, title, artist, track) and _usable_preview_url(song.url):
                    yield song.url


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


async def _kill_and_reap(spawn: asyncio.Task[asyncio.subprocess.Process]) -> None:
    try:
        process = await spawn
    except OSError:
        return
    with suppress(ProcessLookupError):
        os.killpg(process.pid, signal.SIGKILL)
    await process.communicate()


async def _run_process(*args: str, stdout: int, stderr: int, stdin=asyncio.subprocess.DEVNULL) -> bytes | None:
    spawn = asyncio.create_task(asyncio.create_subprocess_exec(
        *args, stdin=stdin, stdout=stdout, stderr=stderr, start_new_session=True,
    ))
    try:
        process = await asyncio.shield(spawn)
        output, errors = await process.communicate()
    except asyncio.CancelledError:
        cleanup = asyncio.create_task(_kill_and_reap(spawn))
        # Keep the process group and its pipes owned until cleanup finishes, even on repeated cancellation.
        while True:
            try:
                await asyncio.shield(cleanup)
                break
            except asyncio.CancelledError:
                if cleanup.cancelled():
                    raise
        raise
    if process.returncode:
        raise subprocess.CalledProcessError(process.returncode, args[0], stderr=errors)
    return output


async def decode_audio(path: Path, seconds: int = PREVIEW_SECONDS) -> bytes:
    stdout = await _run_process(
        "ffmpeg", "-nostdin", "-v", "error", "-threads", "1", "-filter_threads", "1",
        "-protocol_whitelist", "file,pipe", "-format_whitelist", "ogg,matroska,webm,mov,mp3,aac,wav",
        "-i", str(path), "-map", "0:a:0", "-t", str(seconds),
        "-ac", "1", "-ar", str(SAMPLE_RATE), "-f", "f32le", "pipe:1",
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
    )
    if (
        not stdout
        or len(stdout) % 4
        or any(not isfinite(sample) for (sample,) in iter_unpack("<f", stdout))
    ):
        raise ValueError("Preview has no usable audio")
    return stdout


def _album_candidates(
    catalog: list[CatalogTrack], tracks: list[str], sampled: set[str], limit: int,
) -> list[tuple[str, str]]:
    urls = {}
    for name, url, *_ in catalog:
        if isinstance(name, str) and _usable_preview_url(url):
            urls.setdefault(_track_key(name), url)
    ordered = dict.fromkeys(_track_key(track) for track in tracks)
    matched = [track for track in ordered if track in urls and track not in sampled]
    unmatched = [track for track in urls if track not in ordered and track not in sampled]
    candidates = matched + unmatched
    selected = select_tracks(candidates, limit)
    return [(track, urls[track]) for track in selected + [track for track in candidates if track not in selected]]


def _youtube_video(metadata: object, album: str, artist: str, track: str | None) -> str | None:
    if not isinstance(metadata, dict) or not isinstance(metadata.get("entries"), list):
        return None
    query_title = track or album
    query_base = _track_title(query_title)
    album_key, query_key = _track_key(album), _key(query_base)
    expected_variants = set(_YOUTUBE_VARIANT_RE.findall(_key(f"{query_title} {album}")))
    expected_covers = set(_YOUTUBE_COVER_RE.findall(_key(query_title)))
    expected_covers.update(phrase for phrase in _YOUTUBE_COVER_RE.findall(_key(album)) if phrase != "cover")
    expects_live = bool(_LIVE_RECORDING_RE.search(query_title) or _LIVE_RECORDING_RE.search(album))
    if not query_key:
        return None
    best_url = None
    best_score = 0
    for entry in metadata["entries"][:5]:
        if not isinstance(entry, dict):
            continue
        video_id, duration, title = entry.get("id"), entry.get("duration"), entry.get("title")
        if not (isinstance(video_id, str) and _YOUTUBE_ID_RE.fullmatch(video_id)
                and isinstance(duration, (int, float)) and 30 <= duration < 900
                and isinstance(title, str)):
            continue
        live = entry.get("was_live") is True or entry.get("live_status") in ("is_live", "was_live", "is_upcoming")
        if live and not expects_live:
            continue
        title_key = _key(title)
        if (set(_YOUTUBE_VARIANT_RE.findall(title_key)) - expected_variants
                or set(_YOUTUBE_COVER_RE.findall(title_key)) - expected_covers):
            continue

        clean_title = _clean_query(title)
        title_without_label = _YOUTUBE_LABEL_RE.sub("", clean_title)
        candidate_titles = [clean_title, title_without_label]
        parts = _YOUTUBE_TITLE_SEPARATOR_RE.split(title_without_label)
        if artist and len(parts) > 1:
            if _artist_matches(parts[0], artist):
                candidate_titles.append(" - ".join(parts[1:]))
            if _artist_matches(parts[-1], artist):
                candidate_titles.append(" - ".join(parts[:-1]))
        if isinstance(entry.get("track"), str):
            candidate_titles.append(entry["track"])
        if not any(_title_match_rank(_track_title(name), query_base) for name in candidate_titles):
            continue

        primary = entry.get("artist")
        primary = primary.strip() if isinstance(primary, str) else ""
        artists = entry.get("artists")
        if isinstance(artists, str):
            artists = [artists]
        credits = [
            credit for credit in artists if isinstance(credit, str) and credit.strip()
        ] if isinstance(artists, list) else []
        if artist and (
            (primary and not _artist_matches(primary, artist))
            or (credits and not any(_artist_matches(credit, artist) for credit in credits))
        ):
            continue
        creator = entry.get("creator")
        credited = bool(primary or credits) or (
            isinstance(creator, str) and bool(creator.strip()) and _artist_matches(creator, artist)
        )
        channel_match = any(
            isinstance(channel, str) and _artist_matches(re.sub(r"\s*-\s*Topic$", "", channel, flags=re.I), artist)
            for channel in (entry.get("channel"), entry.get("uploader"))
        )
        if artist and not (credited or channel_match):
            continue
        if not artist:
            metadata_album = entry.get("album")
            if not (
                isinstance(metadata_album, str) and _title_match_rank(metadata_album, album) > 0
                or query_key == album_key and _distinctive_track(query_key) and credited
            ):
                continue
        score = 1 + int(credited)
        if score > best_score:
            best_score = score
            best_url = _youtube_watch_url(video_id)
    return best_url


def _youtube_watch_url(video_id: str) -> str:
    return f"https://www.youtube.com/watch?v={video_id}"


def _youtube_playlist_url(playlist_id: str) -> str:
    return f"https://www.youtube.com/playlist?list={playlist_id}"


async def _search_youtube_playlists(query: str, limit: int) -> list[dict]:
    if limit <= 0:
        return []
    from urllib.parse import quote_plus
    search_url = f"https://www.youtube.com/results?search_query={quote_plus(query)}&sp=EgIQAw%253D%253D"
    try:
        async with asyncio.timeout(12):
            output = await _run_process(
                *_YOUTUBE_COMMAND, "--dump-single-json", "--flat-playlist", "--skip-download",
                "--playlist-end", str(limit * 2), "--", search_url,
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
            )
    except (TimeoutError, OSError, subprocess.SubprocessError):
        return []
    metadata = json.loads(output or b"null")
    if not isinstance(metadata, dict) or not isinstance(metadata.get("entries"), list):
        return []
    results = []
    seen = set()
    for entry in metadata["entries"]:
        if not isinstance(entry, dict):
            continue
        playlist_id = entry.get("id")
        if not isinstance(playlist_id, str) or not _YOUTUBE_PLAYLIST_ID_RE.fullmatch(playlist_id) or playlist_id in seen:
            continue
        seen.add(playlist_id)
        title = entry.get("title")
        channel = entry.get("channel") or entry.get("uploader")
        track_count = entry.get("playlist_count")
        thumbnails = entry.get("thumbnails")
        thumb = thumbnails[-1].get("url") if isinstance(thumbnails, list) and thumbnails and isinstance(thumbnails[-1], dict) else None
        results.append({
            "kind": "playlist",
            "videoId": None,
            "playlistId": playlist_id,
            "title": title if isinstance(title, str) and title else playlist_id,
            "channel": channel if isinstance(channel, str) and channel else None,
            "durationSeconds": None,
            "trackCount": track_count if isinstance(track_count, int) and track_count > 0 else None,
            "url": _youtube_playlist_url(playlist_id),
            "thumbnailUrl": thumb if isinstance(thumb, str) and thumb.startswith("https://") else None,
        })
        if len(results) == limit:
            break
    return results


async def search_youtube(query: str, limit: int) -> list[dict]:
    playlist_limit = min(YOUTUBE_PLAYLIST_SEARCH_LIMIT, max(1, limit // 2)) if limit >= 3 else 0
    playlists = await _search_youtube_playlists(query, playlist_limit)
    video_limit = max(1, limit - len(playlists))
    async with asyncio.timeout(20):
        output = await _run_process(
            *_YOUTUBE_COMMAND, "--dump-single-json", "--flat-playlist", "--skip-download",
            "--", f"ytsearch{video_limit}:{query}",
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
        )
    metadata = json.loads(output or b"null")
    if not isinstance(metadata, dict) or not isinstance(metadata.get("entries"), list):
        raise ValueError("Invalid YouTube search response")

    videos = []
    seen = set()
    for entry in metadata["entries"]:
        if not isinstance(entry, dict):
            continue
        video_id = entry.get("id")
        if not isinstance(video_id, str) or not _YOUTUBE_ID_RE.fullmatch(video_id) or video_id in seen:
            continue
        seen.add(video_id)
        title = entry.get("title")
        channel = entry.get("channel") or entry.get("uploader")
        duration = entry.get("duration")
        videos.append({
            "kind": "video",
            "videoId": video_id,
            "playlistId": None,
            "title": title if isinstance(title, str) and title else video_id,
            "channel": channel if isinstance(channel, str) and channel else None,
            "durationSeconds": duration if type(duration) in (int, float) and 0 <= duration < float("inf") else None,
            "trackCount": None,
            "url": _youtube_watch_url(video_id),
            "thumbnailUrl": f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg",
        })
        if len(videos) == video_limit:
            break
    return (playlists + videos)[:limit]


async def inspect_youtube(url: str) -> dict:
    playlist_match = _YOUTUBE_PLAYLIST_URL_RE.fullmatch(url)
    if playlist_match:
        playlist_id = playlist_match[1]
        async with asyncio.timeout(20):
            output = await _run_process(
                *_YOUTUBE_COMMAND, "--dump-single-json", "--flat-playlist", "--skip-download",
                "--playlist-end", str(YOUTUBE_MAX_PLAYLIST_ITEMS), "--", _youtube_playlist_url(playlist_id),
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
            )
        metadata = json.loads(output or b"null")
        if not isinstance(metadata, dict) or not isinstance(metadata.get("entries"), list):
            raise ValueError("Could not read YouTube playlist.")
        items = []
        for entry in metadata["entries"]:
            if not isinstance(entry, dict):
                continue
            vid = entry.get("id")
            if not isinstance(vid, str) or not _YOUTUBE_ID_RE.fullmatch(vid):
                continue
            dur = entry.get("duration")
            items.append({
                "videoId": vid,
                "title": entry.get("title") if isinstance(entry.get("title"), str) and entry.get("title") else vid,
                "durationSeconds": dur if type(dur) in (int, float) and 0 <= dur < float("inf") else None,
                "url": _youtube_watch_url(vid),
            })
        return {
            "kind": "playlist",
            "playlistId": playlist_id,
            "title": metadata.get("title") if isinstance(metadata.get("title"), str) else playlist_id,
            "channel": metadata.get("channel") or metadata.get("uploader") or None,
            "url": _youtube_playlist_url(playlist_id),
            "items": items,
        }

    video_match = _YOUTUBE_URL_RE.fullmatch(url)
    if not video_match:
        raise ValueError("Invalid YouTube URL.")
    video_id = video_match[1]
    async with asyncio.timeout(20):
        output = await _run_process(
            *_YOUTUBE_COMMAND, "--no-playlist", "--dump-single-json", "--skip-download",
            "--", _youtube_watch_url(video_id),
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
        )
    metadata = json.loads(output or b"null")
    if not isinstance(metadata, dict):
        raise ValueError("Could not read YouTube video metadata.")
    duration = metadata.get("duration")
    dur_val = duration if type(duration) in (int, float) and 0 <= duration < float("inf") else None
    raw_chapters = metadata.get("chapters")
    chapters = []
    if isinstance(raw_chapters, list):
        for ch in raw_chapters:
            if not isinstance(ch, dict):
                continue
            start = ch.get("start_time")
            end = ch.get("end_time")
            ch_title = ch.get("title")
            if (
                isinstance(ch_title, str) and ch_title.strip()
                and type(start) in (int, float) and type(end) in (int, float)
                and 0 <= start < end
            ):
                chapters.append({
                    "title": ch_title.strip(),
                    "startSeconds": round(float(start), 2),
                    "endSeconds": round(float(end), 2),
                })
    return {
        "kind": "video",
        "videoId": video_id,
        "title": metadata.get("title") if isinstance(metadata.get("title"), str) else video_id,
        "channel": metadata.get("channel") or metadata.get("uploader") or None,
        "durationSeconds": dur_val,
        "url": _youtube_watch_url(video_id),
        "chapters": chapters,
    }


async def _download_youtube_section(
    url: str, settings: Settings, start_sec: float, end_sec: float,
    *, consume_file=None,
) -> bytes:
    max_bytes = settings.ytdlp_max_filesize_bytes
    max_filesize = "25M" if max_bytes == 25 * 1024 * 1024 else str(max_bytes)
    direct = "[protocol^=http][protocol!=http_dash_segments]"
    audio_format = f"bestaudio[filesize<={max_filesize}]{direct}/bestaudio[filesize_approx<={max_filesize}]{direct}/bestaudio{direct}"
    span = max(5, int(end_sec - start_sec))
    with TemporaryDirectory(prefix="albumlog-youtube-") as directory:
        await _run_process(
            *_YOUTUBE_COMMAND, "--no-playlist", "--no-exec", "--format", audio_format,
            "--download-sections", f"*{int(start_sec)}-{int(end_sec)}", "--retries", "1",
            "--output", str(Path(directory) / "yt-%(id)s.%(ext)s"), "--", url,
            stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL,
        )
        files = [path for path in Path(directory).glob("yt-*") if path.is_file()]
        if len(files) != 1 or files[0].name.endswith((".part", ".ytdl")) or files[0].stat().st_size > max_bytes:
            raise ValueError("YouTube did not return a complete audio file within the size limit")
        if consume_file is not None:
            await consume_file(files[0])
        return await decode_audio(files[0], min(span, settings.ytdlp_max_seconds))


_YT_TRACK_PREFIX_RE = re.compile(r"^\s*(?:\d{1,2}\s*[.\-)\]:]+\s*|\d{1,2}\s+(?=[A-Za-z\u00c0-\u024f\u0400-\u04ff\u3040-\u30ff\u4e00-\u9fff]))")
_YT_NOISE_RE = re.compile(
    r"\s*[\(\[]\s*(?:official(?:\s+music)?\s+(?:audio|video)|audio|lyrics?(?:\s+video)?|"
    r"visuali[sz]er|hd|hq|4k|full(?:\s+version)?|complete(?:\s+version)?|original(?:\s+mix)?|"
    r"explicit|clean|remaster(?:ed)?(?:\s+\d{4})?|topic|music\s+video)\s*[\)\]]",
    re.IGNORECASE,
)


def _clean_yt_segment_variants(title: str) -> list[str]:
    text = _YT_NOISE_RE.sub("", _clean_query(title)).strip()
    text = _YOUTUBE_LABEL_RE.sub("", text).strip()
    variants = [text]
    stripped = _YT_TRACK_PREFIX_RE.sub("", text).strip()
    if stripped and stripped != text:
        variants.append(stripped)
    for sep in (" - ", " – ", " — ", " | ", ": "):
        for v in list(variants):
            if sep in v:
                parts = [p.strip() for p in v.split(sep) if p.strip()]
                if len(parts) >= 2:
                    for p in parts:
                        variants.append(_YT_TRACK_PREFIX_RE.sub("", p).strip() or p)
    keys = []
    for v in variants:
        k = _track_key(v)
        if k and k not in keys:
            keys.append(k)
    return keys


def _fuzzy_title_score(track_key: str, seg_keys: list[str]) -> float:
    if not track_key or not seg_keys:
        return 0.0
    best = 0.0
    t_tokens = set(track_key.split())
    for sk in seg_keys:
        if sk == track_key:
            return 1.0
        if len(track_key) >= 4 and len(sk) >= 4 and (track_key in sk or sk in track_key):
            ratio = min(len(track_key), len(sk)) / max(len(track_key), len(sk))
            best = max(best, 0.80 + 0.14 * ratio)
            continue
        s_tokens = set(sk.split())
        if t_tokens and s_tokens:
            inter = len(t_tokens & s_tokens)
            if inter:
                jaccard = inter / len(t_tokens | s_tokens)
                coverage = inter / len(t_tokens)
                score = 0.55 * jaccard + 0.45 * coverage
                best = max(best, score)
        # Character bigram Dice similarity for single-word / CJK / spelling diffs
        if len(track_key) >= 3 and len(sk) >= 3:
            tb = {track_key[i:i + 2] for i in range(len(track_key) - 1)}
            sb = {sk[i:i + 2] for i in range(len(sk) - 1)}
            if tb and sb:
                dice = 2 * len(tb & sb) / (len(tb) + len(sb))
                best = max(best, dice * 0.92)
    return best


def _match_youtube_segments(segments: list[tuple[str, object]], tracks: list) -> dict:
    """Fuzzy-match playlist items or video chapters to DB tracks (1-to-1 greedy best match)."""
    if not tracks or not segments:
        return {}
    seg_variants = [_clean_yt_segment_variants(seg_title) for seg_title, _ in segments]
    scored: list[tuple[float, int, int]] = []
    for t_idx, track in enumerate(tracks):
        tk = _track_key(track.title)
        if not tk:
            continue
        for s_idx, variants in enumerate(seg_variants):
            score = _fuzzy_title_score(tk, variants)
            if score >= 0.55:
                bonus = 0.04 if t_idx == s_idx else 0.0
                scored.append((score + bonus, t_idx, s_idx))
    scored.sort(key=lambda item: item[0], reverse=True)
    matched = {}
    used_tracks: set[int] = set()
    used_segs: set[int] = set()
    for _, t_idx, s_idx in scored:
        if t_idx in used_tracks or s_idx in used_segs:
            continue
        used_tracks.add(t_idx)
        used_segs.add(s_idx)
        matched[tracks[t_idx]] = segments[s_idx][1]
    if len(segments) == len(tracks) and len(matched) < len(tracks):
        for idx, (track, (_, payload)) in enumerate(zip(tracks, segments)):
            if idx not in used_tracks and idx not in used_segs:
                matched[track] = payload
    return matched


async def fetch_youtube_source(
    source_url: str, tracks: list, settings: Settings, *, on_track_file=None, track_map=None,
) -> tuple[list[bytes], dict]:
    """Fetch audio clips from a YouTube video or playlist URL.

    Returns (album_clips, track_clips_dict).
    - Honors explicit manual overrides in `track_map` ({trackId: {kind, videoId} | {kind, startSeconds, endSeconds}}).
    - Playlist URL: 30s clip per matched track (or up to max_preview_tracks if no DB tracks).
    - Chaptered video (>= 2 chapters): 30s clip per matched chapter (or up to max_preview_tracks).
    - Short unchaptered video (< 6 min): 1 clip (and maps to single track if len(tracks) == 1).
    - Long unchaptered video (>= 6 min): 5 evenly spaced 30s slices across the duration.
    """
    info = await inspect_youtube(source_url)
    album_clips: list[bytes] = []
    track_clips: dict = {}
    manual_map = track_map if isinstance(track_map, dict) else {}

    if info["kind"] == "playlist":
        items = info["items"]
        if not items:
            raise ValueError("YouTube playlist has no playable videos.")
        by_video_id = {item["videoId"]: item for item in items}
        matched = {}
        remaining_tracks = []
        used_vids = set()
        for track in tracks:
            override = manual_map.get(str(track.id))
            if isinstance(override, dict) and override.get("kind") == "video":
                vid = override.get("videoId")
                if isinstance(vid, str) and vid in by_video_id:
                    matched[track] = by_video_id[vid]
                    used_vids.add(vid)
                    continue
            remaining_tracks.append(track)
        remaining_items = [(item["title"], item) for item in items if item["videoId"] not in used_vids]
        matched.update(_match_youtube_segments(remaining_items, remaining_tracks))
        if matched:
            for track in tracks:
                item = matched.get(track)
                if not item:
                    continue
                try:
                    async with asyncio.timeout(settings.ytdlp_timeout_seconds):
                        pcm = await _download_youtube_section(
                            item["url"], settings, 0, PREVIEW_SECONDS,
                            consume_file=(lambda path, t=track: on_track_file(t, path)) if on_track_file else None,
                        )
                    track_clips[track] = pcm
                    album_clips.append(pcm)
                except (TimeoutError, OSError, subprocess.SubprocessError, ValueError) as exc:
                    log.warning("Could not download playlist track %r (%s)", track.title, type(exc).__name__)
        else:
            chosen = select_tracks([item["url"] for item in items], settings.max_preview_tracks)
            for item_url in chosen:
                try:
                    async with asyncio.timeout(settings.ytdlp_timeout_seconds):
                        pcm = await _download_youtube_section(item_url, settings, 0, PREVIEW_SECONDS)
                    album_clips.append(pcm)
                except (TimeoutError, OSError, subprocess.SubprocessError, ValueError) as exc:
                    log.warning("Could not download playlist item %r (%s)", item_url, type(exc).__name__)
        if not album_clips:
            raise ValueError("Could not download audio from the saved YouTube playlist.")
        return album_clips, track_clips

    # Video URL
    video_url = info["url"]
    chapters = info["chapters"]
    duration = info["durationSeconds"] or 0

    if len(chapters) >= 2:
        matched = {}
        remaining_tracks = []
        used_starts = set()
        for track in tracks:
            override = manual_map.get(str(track.id))
            if isinstance(override, dict) and override.get("kind") == "chapter":
                st = override.get("startSeconds")
                en = override.get("endSeconds")
                if type(st) in (int, float) and type(en) in (int, float) and 0 <= st < en:
                    matched[track] = {"startSeconds": float(st), "endSeconds": float(en), "title": track.title}
                    used_starts.add(round(float(st), 1))
                    continue
            remaining_tracks.append(track)
        remaining_chapters = [
            (ch["title"], ch) for ch in chapters if round(float(ch["startSeconds"]), 1) not in used_starts
        ]
        matched.update(_match_youtube_segments(remaining_chapters, remaining_tracks))
        if matched:
            for track in tracks:
                ch = matched.get(track)
                if not ch:
                    continue
                start = ch["startSeconds"]
                end = min(ch["endSeconds"], start + PREVIEW_SECONDS)
                try:
                    async with asyncio.timeout(settings.ytdlp_timeout_seconds):
                        pcm = await _download_youtube_section(
                            video_url, settings, start, end,
                            consume_file=(lambda path, t=track: on_track_file(t, path)) if on_track_file else None,
                        )
                    track_clips[track] = pcm
                    album_clips.append(pcm)
                except (TimeoutError, OSError, subprocess.SubprocessError, ValueError) as exc:
                    log.warning("Could not download chapter %r (%s)", track.title, type(exc).__name__)
        else:
            indices = [round(i * (len(chapters) - 1) / (min(len(chapters), settings.max_preview_tracks) - 1))
                       for i in range(min(len(chapters), settings.max_preview_tracks))]
            for idx in dict.fromkeys(indices):
                ch = chapters[idx]
                start = ch["startSeconds"]
                end = min(ch["endSeconds"], start + PREVIEW_SECONDS)
                try:
                    async with asyncio.timeout(settings.ytdlp_timeout_seconds):
                        pcm = await _download_youtube_section(video_url, settings, start, end)
                    album_clips.append(pcm)
                except (TimeoutError, OSError, subprocess.SubprocessError, ValueError) as exc:
                    log.warning("Could not download chapter %r (%s)", ch["title"], type(exc).__name__)
        if album_clips:
            return album_clips, track_clips

    # Unchaptered video
    if duration >= YOUTUBE_SINGLE_MAX_SECONDS:
        # Long unchaptered album video (>= 6 min): sample 5 evenly spaced 30s slices.
        offsets = [
            min(30, duration * 0.05),
            duration * 0.25,
            duration * 0.50,
            duration * 0.75,
            max(0, min(duration - PREVIEW_SECONDS, duration * 0.90)),
        ]
        for start in offsets:
            end = min(duration, start + PREVIEW_SECONDS)
            if end - start < 5:
                continue
            try:
                async with asyncio.timeout(settings.ytdlp_timeout_seconds):
                    pcm = await _download_youtube_section(video_url, settings, start, end)
                album_clips.append(pcm)
            except (TimeoutError, OSError, subprocess.SubprocessError, ValueError) as exc:
                log.warning("Could not download slice at %ss (%s)", int(start), type(exc).__name__)
        if album_clips:
            return album_clips, track_clips

    # Short video (< 6 min) or fallback
    single_track = tracks[0] if len(tracks) == 1 else None
    pcm = await _download_youtube_section(
        video_url, settings, 0, min(duration or settings.ytdlp_max_seconds, settings.ytdlp_max_seconds),
        consume_file=(lambda path: on_track_file(single_track, path)) if (single_track and on_track_file) else None,
    )
    album_clips.append(pcm)
    if single_track:
        track_clips[single_track] = pcm
    return album_clips, track_clips


async def _download_youtube_audio(url: str, settings: Settings, *, preview: bool = False) -> bytes:
    max_bytes = settings.ytdlp_max_filesize_bytes
    max_filesize = "25M" if max_bytes == 25 * 1024 * 1024 else str(max_bytes)
    direct = "[protocol^=http][protocol!=http_dash_segments]"
    audio_format = f"bestaudio[filesize<={max_filesize}]{direct}/bestaudio[filesize_approx<={max_filesize}]{direct}/bestaudio{direct}"
    duration_filter = ("--match-filter", "duration >= 30 & duration < 900") if preview else ()
    section_args = () if preview else ("--download-sections", f"*0:00-{settings.ytdlp_max_seconds}")
    filesize_args = ("--max-filesize", max_filesize) if preview else ()
    with TemporaryDirectory(prefix="albumlog-youtube-") as directory:
        await _run_process(
            *_YOUTUBE_COMMAND, "--no-playlist", "--no-exec", "--format", audio_format,
            *filesize_args, *duration_filter, *section_args, "--retries", "1",
            "--output", str(Path(directory) / "yt-%(id)s.%(ext)s"), "--", url,
            stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL,
        )
        files = [path for path in Path(directory).glob("yt-*") if path.is_file()]
        if len(files) != 1 or files[0].name.endswith((".part", ".ytdl")) or files[0].stat().st_size > max_bytes:
            raise ValueError("YouTube did not return a complete audio file within the size limit")
        return await decode_audio(files[0], settings.ytdlp_max_seconds)


async def fetch_youtube_url(video_url: str, settings: Settings) -> bytes:
    match = _YOUTUBE_URL_RE.fullmatch(video_url)
    if not match:
        raise ValueError("Invalid saved YouTube audio source. Pick another video.")
    try:
        async with asyncio.timeout(settings.ytdlp_timeout_seconds):
            return await _download_youtube_audio(_youtube_watch_url(match[1]), settings)
    except (OSError, subprocess.SubprocessError, ValueError) as exc:
        raise ValueError("Could not download or decode the saved YouTube audio source. Pick another video.") from exc


async def _youtube_clip(title: str, artist: str, tracks: list[str], settings: Settings) -> bytes | None:
    album = _base_title(title)
    track = _clean_query(select_tracks(tracks, 1)[0]) if tracks else None
    prefix = artist or album
    query_title = track or album
    query = f"{prefix} {query_title}".strip() if _key(prefix) != _key(query_title) else query_title
    if not query:
        return None
    try:
        async with asyncio.timeout(settings.ytdlp_timeout_seconds):
            queries = dict.fromkeys((query, *_search_queries(query_title, prefix)[1:]))
            for query in queries:
                metadata = await _run_process(
                    *_YOUTUBE_COMMAND, "--no-playlist", "--no-exec", "--dump-single-json",
                    "--skip-download", "--ignore-errors", "--extractor-retries", "1",
                    "--", f"ytsearch5:{query}",
                    stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
                )
                url = _youtube_video(json.loads(metadata or b"null"), album, artist, track)
                if url:
                    return await _download_youtube_audio(url, settings, preview=True)
    except (OSError, subprocess.SubprocessError, ValueError) as exc:
        log.warning("Could not read YouTube audio for %r (%s)", query, type(exc).__name__)
    return None


async def fetch_previews(
    client: httpx.AsyncClient, title: str, artist: str | None, tracks: list[str], limit: int,
    *, settings: Settings | None = None, provider_cooldown_until: dict[str, float] | None = None,
    album_catalogs: AlbumCatalogs | None = None,
) -> list[bytes]:
    if limit <= 0:
        return []
    artist = _clean_query(artist or "")
    clips = []
    seen_urls = set()
    sampled = set()
    itunes = _ITunesRequests(client)
    album_stages = _album_stages(client, itunes, title, artist)
    stages = album_stages + ((ITUNES, None, None, ()), (DEEZER, None, None, ()))
    catalogs = {} if album_catalogs is None else album_catalogs
    cooldowns = {} if provider_cooldown_until is None else provider_cooldown_until
    blocked_providers = set()
    itunes_album_attempts = 0
    transient_error = None
    retry_after = 0
    loop = asyncio.get_running_loop()
    deadline = loop.time() + ALBUM_LOOKUP_SECONDS

    with TemporaryDirectory(prefix="albumlog-previews-") as directory:
        path = Path(directory) / "preview"

        def record_transient(exc: Exception) -> int:
            nonlocal transient_error, retry_after
            transient_error = exc
            delay = _retry_after(exc)
            retry_after = max(retry_after, delay)
            return delay

        async def add_clip(track: str, url: str) -> bool:
            nonlocal attempts
            if url in seen_urls:
                return False
            seen_urls.add(url)
            attempts += 1
            try:
                await _download(client, url, path)
                clips.append(await decode_audio(path))
                sampled.add(track)
                return True
            except (httpx.HTTPError, OSError, subprocess.SubprocessError, ValueError) as exc:
                if _limits_provider(exc):
                    raise
                if _transient(exc):
                    record_transient(exc)
                log.warning("Could not read preview for %r (%s)", track, _error_detail(exc))
                return False
            finally:
                path.unlink(missing_ok=True)

        for index, (provider, country, fetch, args) in enumerate(stages):
            if index == len(album_stages) and clips:
                break
            if (country == "JP" and clips) or provider in blocked_providers:
                continue
            cooldown_remaining = cooldowns.get(provider, 0) - monotonic()
            if cooldown_remaining > 0:
                retry_after = max(retry_after, ceil(cooldown_remaining))
                blocked_providers.add(provider)
                continue
            cooldowns.pop(provider, None)
            attempts = itunes_album_attempts if country == "JP" else 0
            # Leave time for the remaining stages if a provider stalls.
            remaining_stages = (len(album_stages) if clips and fetch else len(stages)) - index
            timeout = (deadline - loop.time()) / remaining_stages
            try:
                async with asyncio.timeout(timeout):
                    if fetch:
                        catalog = await _album_catalog(catalogs, provider, country, fetch, args)
                        candidates = _album_candidates(catalog, tracks, sampled, limit - len(clips))
                        for track, url in candidates:
                            # Reserve an attempt for Japan until the US storefront yields audio.
                            reserve = int(country == "US" and not clips)
                            if attempts >= MAX_ATTEMPTS_PER_PROVIDER - reserve:
                                break
                            await add_clip(track, url)
                            if len(clips) == limit:
                                return clips
                    else:
                        for track in select_tracks(tracks or [title], limit):
                            name = _clean_query(track)
                            key = _track_key(name)
                            if key in sampled or attempts >= MAX_ATTEMPTS_PER_PROVIDER:
                                continue
                            async for url in _song_urls(client, itunes, provider, title, artist, name):
                                if await add_clip(key, url):
                                    break
                                if attempts >= MAX_ATTEMPTS_PER_PROVIDER:
                                    break
                            if len(clips) == limit:
                                return clips
            except (TimeoutError, httpx.HTTPError) as exc:
                delay = record_transient(exc)
                if _limits_provider(exc):
                    blocked_providers.add(provider)
                    if delay:
                        cooldowns[provider] = max(cooldowns.get(provider, 0), monotonic() + delay)
                log.warning("Preview lookup unavailable at %s for %r by %r (%s)",
                            provider, title, artist, _error_detail(exc))
            finally:
                if country == "US":
                    itunes_album_attempts = attempts

    if not clips and (transient_error is not None or retry_after):
        detail = _error_detail(transient_error) if transient_error is not None else "provider cooling down"
        raise PreviewCatalogUnavailable(retry_after, detail) from transient_error
    if not clips and settings and settings.enable_ytdlp_fallback:
        clip = await _youtube_clip(title, artist, tracks, settings)
        if clip:
            clips.append(clip)
    return clips
