import asyncio
import json
import signal
from pathlib import Path
from subprocess import CalledProcessError
from unittest.mock import AsyncMock

import httpx
import pytest

from embedder.app import previews
from embedder.app.config import Settings

APPLE_CLIP = "https://audio-ssl.itunes.apple.com/a"
DEEZER_CLIP = "https://cdnt-preview.dzcdn.net/b"
YOUTUBE_ID = "abc123DEF_9"
YOUTUBE_URL = f"https://www.youtube.com/watch?v={YOUTUBE_ID}"


def youtube_entry(**overrides):
    return {"id": YOUTUBE_ID, "title": "Song", "artist": "Artist", "duration": 180, **overrides}


def metadata_process(*entries):
    metadata = json.dumps({"entries": entries}).encode()
    return AsyncMock(returncode=0, communicate=AsyncMock(return_value=(metadata, None)))


def fetch(handler, tracks, limit=1, *, title="Album", artist="Artist", settings=None):
    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await previews.fetch_previews(client, title, artist, tracks, limit, settings=settings)

    return asyncio.run(run())


def test_select_tracks_evenly():
    tracks = list("abcdefghijkl")
    assert previews.select_tracks(tracks, 5) == list("adgil")
    assert previews.select_tracks(tracks, 1) == ["g"]
    assert previews.select_tracks(["a", "b"], 5) == ["a", "b"]
    assert previews.select_tracks([], 5) == []


@pytest.mark.parametrize("apple_status", [200, 404, "decode_error", "missing"])
def test_itunes_then_deezer_and_temp_cleanup(monkeypatch, apple_status):
    requests = []
    temp_paths = []

    def handler(request):
        requests.append(request.url.host + request.url.path)
        match request.url.host, request.url.path:
            case "itunes.apple.com", "/search":
                return httpx.Response(200, json={"results": [
                    {"collectionId": 9, "collectionName": "Album", "artistName": "Wrong artist"},
                    {"collectionId": 1, "collectionName": "Album", "artistName": "Artist"},
                ]})
            case "itunes.apple.com", "/lookup":
                assert request.url.params["id"] == "1"
                songs = [] if apple_status == "missing" else [{
                    "kind": "song", "trackName": "Track", "previewUrl": APPLE_CLIP,
                }]
                return httpx.Response(200, json={"results": songs})
            case "audio-ssl.itunes.apple.com", "/a":
                return httpx.Response(404 if apple_status == 404 else 200, content=b"apple")
            case "api.deezer.com", "/search/album":
                return httpx.Response(200, json={
                    "data": [{"id": 2, "title": "Album", "artist": {"name": "Artist"}}],
                })
            case "api.deezer.com", "/album/2/tracks":
                return httpx.Response(200, json={
                    "data": [{"title": "Track", "preview": DEEZER_CLIP}], "total": 1,
                })
            case "cdnt-preview.dzcdn.net", "/b":
                return httpx.Response(200, content=b"deezer")
        pytest.fail(f"Unexpected request {request.url}")

    async def decode(path):
        temp_paths.append(path)
        if path.read_bytes() == b"apple":
            if apple_status == "decode_error":
                raise CalledProcessError(1, "ffmpeg")
            return b"apple clip"
        assert path.read_bytes() == b"deezer"
        return b"deezer clip"

    monkeypatch.setattr(previews, "decode_audio", decode)
    spawn = AsyncMock(side_effect=AssertionError("Unexpected yt-dlp"))
    monkeypatch.setattr(asyncio, "create_subprocess_exec", spawn)
    clips = fetch(handler, ["TRACK"], settings=Settings("unused"))

    assert len(clips) == 1
    assert clips[0] == (b"apple clip" if apple_status == 200 else b"deezer clip")
    assert ("api.deezer.com/search/album" in requests) == (apple_status != 200)
    assert temp_paths
    assert all(not path.exists() and not path.parent.exists() for path in temp_paths)
    spawn.assert_not_awaited()


def test_deezer_catalog_supplies_track_names_without_local_tracks(monkeypatch):
    monkeypatch.setattr(previews, "_itunes_tracks", AsyncMock(return_value=[]))
    monkeypatch.setattr(previews, "_deezer_tracks", AsyncMock(return_value=[("Track", DEEZER_CLIP)]))
    monkeypatch.setattr(previews, "decode_audio", AsyncMock(return_value=b"clip"))
    assert len(fetch(lambda _: httpx.Response(200), [], 5)) == 1


def test_preview_download_restricts_hosts(tmp_path: Path):
    async def download():
        transport = httpx.MockTransport(lambda _: pytest.fail("Unexpected request"))
        async with httpx.AsyncClient(transport=transport) as client:
            await previews._download(client, "https://audio.itunes.apple.com.example.org/clip", tmp_path / "a")

    with pytest.raises(ValueError, match="Unexpected preview URL"):
        asyncio.run(download())


def test_preview_cleanup_when_download_is_over_limit(monkeypatch):
    paths = []
    download = previews._download

    async def record(client, url, path):
        paths.append(path)
        await download(client, url, path)

    monkeypatch.setattr(previews, "MAX_PREVIEW_BYTES", 3)
    monkeypatch.setattr(previews, "_download", record)
    monkeypatch.setattr(previews, "_itunes_tracks", AsyncMock(return_value=[("Track", APPLE_CLIP)]))
    monkeypatch.setattr(previews, "_deezer_tracks", AsyncMock(return_value=[]))
    assert fetch(lambda _: httpx.Response(200, stream=Chunks(b"lo", b"ng")), ["Track"]) == []
    assert len(paths) == 1 and not paths[0].parent.exists()


class Chunks(httpx.AsyncByteStream):
    def __init__(self, *chunks):
        self.chunks = chunks
        self.read = []
        self.closed = False

    async def __aiter__(self):
        for chunk in self.chunks:
            self.read.append(chunk)
            yield chunk

    async def aclose(self):
        self.closed = True


def test_sparse_album_samples_only_usable_urls(monkeypatch):
    tracks = [f"Track {i}" for i in range(7)]
    urls = {
        0: "http://audio-ssl.itunes.apple.com/0",
        1: f"{APPLE_CLIP}/1",
        2: f"{APPLE_CLIP}/2",
        5: f"{APPLE_CLIP}/5",
        6: "https://audio-ssl.itunes.apple.com:bad/6",
    }
    catalog = [(track, urls.get(i, "")) for i, track in enumerate(tracks)]
    monkeypatch.setattr(previews, "_itunes_tracks", AsyncMock(return_value=catalog))
    deezer = AsyncMock()
    monkeypatch.setattr(previews, "_deezer_tracks", deezer)
    monkeypatch.setattr(previews, "decode_audio", AsyncMock(return_value=b"clip"))
    requested = []

    def handler(request):
        requested.append(str(request.url))
        return httpx.Response(200)

    assert len(fetch(handler, tracks, 3)) == 3
    assert requested == [urls[1], urls[2], urls[5]]
    deezer.assert_not_awaited()


def test_replaces_failed_download_and_decode(monkeypatch):
    tracks = [f"Track {i}" for i in range(5)]
    catalog = [(track, f"{APPLE_CLIP}/{i}") for i, track in enumerate(tracks)]
    monkeypatch.setattr(previews, "_itunes_tracks", AsyncMock(return_value=catalog))
    requested = []

    def handler(request):
        number = int(request.url.path.rsplit("/", 1)[1])
        requested.append(number)
        return httpx.Response(404 if number == 0 else 200, content=str(number).encode())

    async def decode(path):
        number = int(path.read_bytes())
        if number == 4:
            raise CalledProcessError(1, "ffmpeg")
        return str(number).encode()

    monkeypatch.setattr(previews, "decode_audio", decode)
    assert fetch(handler, tracks, 2) == [b"1", b"2"]
    assert requested == [0, 4, 1, 2]


def test_limits_attempts_even_when_both_catalogs_have_more_tracks(monkeypatch):
    budget = previews.MAX_ATTEMPTS_PER_PROVIDER
    tracks = [f"Track {i}" for i in range(budget + 5)]
    for provider, url in (("_itunes_tracks", APPLE_CLIP), ("_deezer_tracks", DEEZER_CLIP)):
        catalog = [(track, f"{url}/{i}") for i, track in enumerate(tracks)]
        monkeypatch.setattr(previews, provider, AsyncMock(return_value=catalog))
    requests = []
    monkeypatch.setattr(previews, "decode_audio", AsyncMock(return_value=b"song clip"))

    def handler(request):
        host = request.url.host
        if host in {"audio-ssl.itunes.apple.com", "cdnt-preview.dzcdn.net"}:
            requests.append(host)
            return httpx.Response(200 if str(request.url) == APPLE_CLIP else 404)
        if request.url.params.get("entity") == "song":
            assert requests == ["audio-ssl.itunes.apple.com"] * budget + ["cdnt-preview.dzcdn.net"] * budget
            track = previews.select_tracks(tracks, 1)[0]
            return httpx.Response(200, json={"results": [
                {"kind": "song", "trackName": track, "artistName": "Artist", "previewUrl": APPLE_CLIP},
            ]})
        return empty_catalog(request)

    assert fetch(handler, tracks) == [b"song clip"]
    assert len(requests) == 2 * budget + 1


@pytest.mark.parametrize("declares_length", [True, False])
def test_catalog_rejects_oversize_bodies_and_falls_back(monkeypatch, declares_length):
    # The valid JSON prefix would otherwise look like a successful empty iTunes lookup.
    stream = Chunks(b'{"results":[]}', b" " * 1024, b"never read")
    monkeypatch.setattr(previews, "MAX_CATALOG_BYTES", 1024)
    deezer = AsyncMock(return_value=[("Track", DEEZER_CLIP)])
    monkeypatch.setattr(previews, "_deezer_tracks", deezer)
    monkeypatch.setattr(previews, "decode_audio", AsyncMock(return_value=b"clip"))
    headers = {"Content-Length": "2048"} if declares_length else {}

    def handler(request):
        if request.url.host == "itunes.apple.com":
            assert request.headers["accept-encoding"] == "identity"
            if request.url.params["country"] == "US":
                return httpx.Response(200, headers=headers, stream=stream)
            return empty_catalog(request)
        assert str(request.url) == DEEZER_CLIP
        return httpx.Response(200)

    assert len(fetch(handler, ["Track"])) == 1
    assert stream.read == ([] if declares_length else list(stream.chunks[:2]))
    assert stream.closed


def test_deezer_stops_paging_and_keeps_previews_from_capped_pages(monkeypatch):
    monkeypatch.setattr(previews, "_itunes_tracks", AsyncMock(return_value=[]))
    monkeypatch.setattr(previews, "decode_audio", AsyncMock(return_value=b"clip"))
    indices = []

    def handler(request):
        match request.url.path:
            case "/search/album":
                return httpx.Response(200, json={
                    "data": [{"id": 2, "title": "Album", "artist": {"name": "Artist"}}],
                })
            case "/album/2/tracks":
                index = int(request.url.params["index"])
                indices.append(index)
                return httpx.Response(200, json={
                    "data": [{"title": f"Track {index}", "preview": DEEZER_CLIP}], "total": 1_000_000,
                })
            case "/b":
                return httpx.Response(200)
        pytest.fail(f"Unexpected request {request.url}")

    assert len(fetch(handler, [])) == 1
    assert indices == [0, 1, 2, 3, 4]


def test_album_deadline_interrupts_stream_and_returns_partial_clips(monkeypatch):
    class HangingStream(Chunks):
        async def __aiter__(self):
            yield b"partial preview"
            await asyncio.Event().wait()

    stream = HangingStream()
    monkeypatch.setattr(previews, "ALBUM_LOOKUP_SECONDS", 0.05)
    monkeypatch.setattr(previews, "_itunes_tracks", AsyncMock(return_value=[
        ("First", APPLE_CLIP), ("Second", APPLE_CLIP + "/slow"),
    ]))
    deezer = AsyncMock(return_value=[])
    monkeypatch.setattr(previews, "_deezer_tracks", deezer)
    monkeypatch.setattr(previews, "decode_audio", AsyncMock(return_value=b"clip"))

    def handler(request):
        if str(request.url) == APPLE_CLIP:
            return httpx.Response(200)
        return httpx.Response(200, stream=stream)

    spawn = AsyncMock(side_effect=AssertionError("Unexpected yt-dlp"))
    monkeypatch.setattr(asyncio, "create_subprocess_exec", spawn)
    assert len(fetch(handler, ["First", "Second"], 2, settings=Settings("unused"))) == 1
    assert stream.closed
    deezer.assert_awaited_once()
    spawn.assert_not_awaited()


def test_decode_cancellation_kills_and_reaps_ffmpeg(monkeypatch, tmp_path):
    async def run():
        started = asyncio.Event()

        class Decoder:
            pid = 12345
            returncode = None
            reaped = False

            async def communicate(self):
                started.set()
                if self.returncode is None:
                    await asyncio.Event().wait()
                self.reaped = True
                return b"", b""

        decoder = Decoder()

        def kill(pid, sig):
            assert (pid, sig) == (decoder.pid, signal.SIGKILL)
            decoder.returncode = -sig

        monkeypatch.setattr(previews.os, "killpg", kill)
        monkeypatch.setattr(asyncio, "create_subprocess_exec", AsyncMock(return_value=decoder))
        task = asyncio.create_task(previews.decode_audio(tmp_path / "preview"))
        await asyncio.wait_for(started.wait(), timeout=1)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert decoder.returncode == -9 and decoder.reaped

    asyncio.run(run())


def test_matches_curly_apostrophes_punctuation_editions_and_cobilled_artists(monkeypatch):
    queries = []

    def handler(request):
        match request.url.host, request.url.path:
            case "itunes.apple.com", "/search":
                term = request.url.params["term"]
                queries.append(term)
                if "Deluxe" in term:
                    return httpx.Response(200, json={"results": []})
                return httpx.Response(200, json={"results": [
                    {"collectionId": 7, "collectionName": "The Click", "artistName": "AJR"},
                ]})
            case "itunes.apple.com", "/lookup":
                return httpx.Response(200, json={"results": [
                    {"kind": "song", "trackName": "Overture (2017 Remaster)", "previewUrl": APPLE_CLIP},
                ]})
            case "audio-ssl.itunes.apple.com", "/a":
                return httpx.Response(200, content=b"apple")
        pytest.fail(f"Unexpected request {request.url}")

    monkeypatch.setattr(previews, "decode_audio", AsyncMock(return_value=b"clip"))

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await previews.fetch_previews(
                client, "The Click (Deluxe Edition)", "AJR", ["Completely Different Track Name"], 1,
            )

    assert asyncio.run(run()) == [b"clip"]
    assert queries == ["AJR The Click (Deluxe Edition)", "AJR The Click"]


def test_matching_helpers_handle_apostrophes_commas_diacritics_and_cobilled():
    assert previews._title_match_rank(
        "Whatever People Say I Am, That's What I'm Not",
        "Whatever People Say I Am, That\u2019s What I\u2019m Not",
    ) == 2
    assert previews._title_match_rank("The Queen Is Dead (2011 Remaster)", "The Queen Is Dead") == 1
    assert previews._artist_matches("Tyler, The Creator", "Tyler The Creator")
    assert previews._artist_matches("Stan Getz & Jo\u00e3o Gilberto", "Joao Gilberto")
    assert previews._artist_matches("L.A.B", "L.A.B.")
    assert not previews._artist_matches("Wrong artist", "Artist")
    assert not previews._artist_matches("Tyler, The Creator", "Tyler")


def test_artist_parts_split_latin_and_cjk_without_losing_full_credit():
    artist = "攬佬SKAI ISYOURGOD"
    assert previews._artist_parts(artist) == {"攬佬skai isyourgod", "攬佬", "skai isyourgod"}
    assert previews._artist_matches("SKAI ISYOURGOD", artist)
    assert previews._artist_matches("攬佬", artist)
    assert previews._artist_parts("Röyksopp宇多田ヒカル") == {"royksopp宇多田ヒカル", "royksopp", "宇多田ヒカル"}


@pytest.mark.parametrize("title,halves", [
    ("八方來財(Stacks from All Sides)", ["八方來財", "Stacks from All Sides"]),
    ("Stacks from All Sides（八方來財）", ["Stacks from All Sides", "八方來財"]),
])
def test_bilingual_title_matching_and_search(title, halves):
    assert previews._title_match_rank(title, title) == 2
    for name in halves:
        assert previews._title_match_rank(name, title) == 1
        assert previews._title_match_rank(title, f"{name} (Deluxe Edition)") == 1
    assert previews._search_queries(title, "Artist") == [
        f"Artist {previews._clean_query(title)}", *(f"Artist {name}" for name in halves),
    ]
    assert previews._title_match_rank(halves[0], f"{halves[0]} (Live)") == 0
    assert previews._title_match_rank("八方來財 (Incorrect Translation)", title) == 0
    video = youtube_entry(title=f"攬佬 - {halves[0]}", artist="SKAI ISYOURGOD")
    assert previews._youtube_video({"entries": [video]}, title, "攬佬SKAI ISYOURGOD", None) == YOUTUBE_URL



@pytest.mark.parametrize("suffix", ["- Single", "- EP", "(Single)", "(EP)"])
def test_format_characters_and_single_editions(suffix):
    title = "\u200ewhatever\u200bnow\u200fis\ufeffcalled"
    assert previews._clean_query(title) == "whatevernowiscalled"
    assert previews._key(title) == "whatevernowiscalled"
    assert previews._title_match_rank(f"{title} {suffix}", "whatevernowiscalled") == 1
    assert previews._base_title(f"{title} - single session") == "whatevernowiscalled - single session"


def test_itunes_looks_up_japanese_release_in_matching_storefront(monkeypatch):
    monkeypatch.setattr(previews, "decode_audio", AsyncMock(return_value=b"clip"))
    requests = []

    def handler(request):
        country = request.url.params.get("country")
        requests.append((request.url.path, country))
        if request.url.path == "/search":
            assert request.url.params["term"] == "宇多田ヒカル 初恋"
            wrong_artist = {"collectionId": 1, "collectionName": "初恋", "artistName": "別人"}
            release = {"collectionId": 2, "collectionName": "初恋", "artistName": "宇多田ヒカル"}
            return httpx.Response(200, json={"results": [wrong_artist if country == "US" else release]})
        if request.url.path == "/lookup":
            assert request.url.params["id"] == "2"
            return httpx.Response(200, json={"results": [
                {"kind": "song", "trackName": "初恋", "previewUrl": APPLE_CLIP},
            ]})
        assert str(request.url) == APPLE_CLIP
        return httpx.Response(200)

    assert fetch(handler, [], title="\u200e初恋", artist="宇多田ヒカル") == [b"clip"]
    assert requests == [("/search", "US"), ("/search", "JP"), ("/lookup", "JP"), ("/a", None)]


@pytest.mark.parametrize("provider", ["itunes", "deezer"])
@pytest.mark.parametrize("artist,expected_artist,album,collection,fallback_query", [
    ("Artist", "Artist & Guest", "Album", "Some other release", False),
    ("Artist", "Various Artists", "Sidewalk Stories", "Sidewalk Stories", True),
    (None, "Any Artist", "Album", "Album - Single", True),
])
def test_song_fallback_matches_track_and_artist_or_release(
    monkeypatch, provider, artist, expected_artist, album, collection, fallback_query,
):
    monkeypatch.setattr(previews, "decode_audio", AsyncMock(return_value=b"clip"))
    requests = []

    def result(track, performer, collection, url):
        if provider == "itunes":
            return {"kind": "song", "trackName": track, "artistName": performer,
                    "collectionName": collection, "collectionArtistName": artist, "previewUrl": url}
        return {"title": track, "artist": {"name": performer},
                "album": {"title": collection, "artist": {"name": artist}}, "preview": url}

    def handler(request):
        url = request.url
        params = url.params
        is_itunes = url.host == "itunes.apple.com"
        requests.append((url.host, url.path, params.get("entity")))
        if str(url) == APPLE_CLIP:
            return httpx.Response(200)
        assert url.host in {"itunes.apple.com", "api.deezer.com"}, url
        results = []
        if (params.get("entity") == "song" if is_itunes else url.path == "/search/track"):
            expected_query = f"{album if fallback_query else artist} Accordion"
            query = params.get("term") if is_itunes else params.get("q")
            if is_itunes == (provider == "itunes") and query == expected_query:
                wrong_credit_album = album if artist else "Unrelated Album"
                results = [
                    result("Different track", expected_artist, collection, APPLE_CLIP + "/wrong-title"),
                    result("Accordion", "Unrelated Artist", wrong_credit_album, APPLE_CLIP + "/wrong-credit"),
                    result("Accordion", expected_artist, collection, "https://outside.example/clip"),
                    result("\u200eAccordion (2017 Remaster)", expected_artist, collection, APPLE_CLIP),
                ]
        return httpx.Response(200, json={"results" if is_itunes else "data": results})

    spawn = AsyncMock(side_effect=AssertionError("Unexpected yt-dlp"))
    monkeypatch.setattr(asyncio, "create_subprocess_exec", spawn)
    assert fetch(handler, ["First", "Accordion", "Last"], title=album, artist=artist,
                 settings=Settings("unused")) == [b"clip"]
    assert requests[:3] == [
        ("itunes.apple.com", "/search", "album"),
        ("itunes.apple.com", "/search", "album"),
        ("api.deezer.com", "/search/album", None),
    ]
    spawn.assert_not_awaited()


def empty_catalog(request):
    key = "results" if request.url.host == "itunes.apple.com" else "data"
    return httpx.Response(200, json={key: []})


def test_song_fallback_uses_title_when_album_has_no_tracks(monkeypatch):
    monkeypatch.setattr(previews, "decode_audio", AsyncMock(return_value=b"clip"))
    storefronts = []

    def handler(request):
        if str(request.url) == APPLE_CLIP:
            return httpx.Response(200)
        if request.url.params.get("entity") == "song":
            assert request.url.params["term"] == "Artist Album"
            country = request.url.params["country"]
            storefronts.append(country)
            results = [] if country == "US" else [
                {"kind": "song", "trackName": "Album", "artistName": "Artist", "previewUrl": APPLE_CLIP},
            ]
            return httpx.Response(200, json={"results": results})
        return empty_catalog(request)

    assert fetch(handler, []) == [b"clip"]
    assert storefronts == ["US", "JP"]


@pytest.mark.parametrize("size,expected", [(None, "25M"), (1000, "1000")])
def test_ytdlp_only_after_both_providers_exhaust_album_and_song_lookups(monkeypatch, size, expected):
    requests = []
    output_paths = []

    def handler(request):
        requests.append((request.url.path, request.url.params.get("entity")))
        return empty_catalog(request)

    async def spawn(*args, **kwargs):
        assert requests[:3] == [("/search", "album"), ("/search", "album"), ("/search/album", None)]
        assert ("/search", "song") in requests[3:]
        assert requests[-1] == ("/search/track", None)
        assert args[0] == "yt-dlp"
        if "--dump-single-json" in args:
            assert "--skip-download" in args and args[-2:] == ("--", "ytsearch5:-flag")
            return metadata_process(
                youtube_entry(id="abcdefghijk", title="-flag (cover)", track="-flag", album="-flag"),
                youtube_entry(title="-flag", album="-flag"),
            )
        assert args[-2:] == ("--", YOUTUBE_URL)
        assert args[args.index("--max-filesize") + 1] == expected
        formats = args[args.index("--format") + 1].split("/")
        assert formats == [f"bestaudio[{size_field}<={expected}][protocol^=http][protocol!=http_dash_segments]"
                           for size_field in ("filesize", "filesize_approx")]
        output = Path(args[args.index("--output") + 1]).parent / "yt-a.webm"
        output_paths.append(output)
        output.write_bytes(b"audio")
        assert kwargs["start_new_session"]
        return AsyncMock(returncode=0, communicate=AsyncMock(return_value=(None, None)))

    monkeypatch.setattr(asyncio, "create_subprocess_exec", spawn)
    decode = AsyncMock(return_value=b"full song")
    monkeypatch.setattr(previews, "decode_audio", decode)
    options = {} if size is None else {"ytdlp_max_filesize_bytes": size}
    settings = Settings("unused", ytdlp_max_seconds=150, **options)
    assert fetch(handler, [], title="-flag", artist=None, settings=settings) == [b"full song"]
    [path] = output_paths
    decode.assert_awaited_once_with(path, 150)
    assert not path.parent.exists()


def test_disabled_ytdlp_returns_no_clip(monkeypatch):
    spawn = AsyncMock(side_effect=AssertionError("Unexpected yt-dlp"))
    monkeypatch.setattr(asyncio, "create_subprocess_exec", spawn)
    assert fetch(empty_catalog, [], settings=Settings("unused", enable_ytdlp_fallback=False)) == []
    spawn.assert_not_awaited()


def test_direct_youtube_audio_normalizes_url_and_cleans_up(monkeypatch):
    async def spawn(*args, **kwargs):
        assert args[-2:] == ("--", YOUTUBE_URL)
        assert args[args.index("--max-filesize") + 1] == "25M"
        assert "bestaudio[filesize<=25M][protocol^=http][protocol!=http_dash_segments]" in args[
            args.index("--format") + 1
        ]
        assert "--match-filter" not in args and "--no-playlist" in args
        assert kwargs["start_new_session"]
        directory = Path(args[args.index("--output") + 1]).parent
        (directory / "yt-a.webm").write_bytes(b"audio")
        return AsyncMock(returncode=0, communicate=AsyncMock(return_value=(None, None)))

    monkeypatch.setattr(asyncio, "create_subprocess_exec", spawn)
    decode = AsyncMock(return_value=b"clip")
    monkeypatch.setattr(previews, "decode_audio", decode)
    settings = Settings("unused", enable_ytdlp_fallback=False, ytdlp_max_seconds=150)
    assert asyncio.run(previews.fetch_youtube_url(f"https://youtu.be/{YOUTUBE_ID}", settings)) == b"clip"
    path, seconds = decode.call_args.args
    assert seconds == 150 and not path.parent.exists()


@pytest.mark.parametrize("url", [
    "-flag", "https://youtu.be/short", f"{YOUTUBE_URL}&list=playlist",
    f"https://www.youtube.com.evil.test/watch?v={YOUTUBE_ID}", f"https://youtu.be/{YOUTUBE_ID}/",
])
def test_direct_youtube_audio_rejects_invalid_urls_before_spawning(monkeypatch, url):
    spawn = AsyncMock()
    monkeypatch.setattr(asyncio, "create_subprocess_exec", spawn)
    with pytest.raises(ValueError, match="Invalid saved YouTube audio source"):
        asyncio.run(previews.fetch_youtube_url(url, Settings("unused")))
    spawn.assert_not_awaited()


@pytest.mark.parametrize("name,size", [("yt-a.webm", 4), ("yt-a.webm.part", 2)])
def test_ytdlp_rejects_oversize_or_partial_download(monkeypatch, name, size):
    output_paths = []

    async def spawn(*args, **_):
        if "--dump-single-json" in args:
            return metadata_process(youtube_entry(title="Album"))
        directory = Path(args[args.index("--output") + 1]).parent
        output_paths.append(directory)
        (directory / name).write_bytes(b"x" * size)
        return AsyncMock(returncode=0, communicate=AsyncMock(return_value=(None, None)))

    monkeypatch.setattr(asyncio, "create_subprocess_exec", spawn)
    decode = AsyncMock()
    monkeypatch.setattr(previews, "decode_audio", decode)
    assert fetch(empty_catalog, [], settings=Settings("unused", ytdlp_max_filesize_bytes=3)) == []
    decode.assert_not_awaited()
    assert output_paths and all(not directory.exists() for directory in output_paths)


@pytest.mark.parametrize("program", ["yt-dlp", "ffmpeg"])
@pytest.mark.parametrize("stop", ["timeout", "cancel"])
def test_ytdlp_fallback_reaps_stuck_process_and_cleans_files(monkeypatch, program, stop):
    async def run():
        started = asyncio.Event()
        directories = []

        class Process:
            pid = 12345
            returncode = None
            reaped = False

            async def communicate(self):
                started.set()
                if self.returncode is None:
                    await asyncio.Event().wait()
                self.reaped = True
                return b"", b""

        process = Process()

        def kill(pid, sig):
            assert (pid, sig) == (process.pid, signal.SIGKILL)
            process.returncode = -sig

        async def spawn(*args, **_):
            if "--dump-single-json" in args:
                return metadata_process(youtube_entry())
            if args[0] == "yt-dlp":
                directory = Path(args[args.index("--output") + 1]).parent
                directories.append(directory)
                (directory / "yt-a.m4a").touch()
                if program == "ffmpeg":
                    return AsyncMock(returncode=0, communicate=AsyncMock(return_value=(None, None)))
            assert args[0] == program
            return process

        monkeypatch.setattr(previews.os, "killpg", kill)
        monkeypatch.setattr(asyncio, "create_subprocess_exec", spawn)
        timeout = 0.1 if stop == "timeout" else 90
        task = asyncio.create_task(previews._youtube_clip(
            "Album", "Artist", ["Song"], Settings("unused", ytdlp_timeout_seconds=timeout),
        ))
        await asyncio.wait_for(started.wait(), timeout=1)
        if stop == "cancel":
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
        else:
            assert await task is None
        assert process.returncode == -signal.SIGKILL and process.reaped
        assert directories and all(not directory.exists() for directory in directories)

    asyncio.run(run())


def test_ytdlp_settings_from_env(monkeypatch):
    for name, value in {
        "DATABASE_URL": "unused",
        "ENABLE_YTDLP_FALLBACK": "false",
        "YTDLP_TIMEOUT_SECONDS": "45",
        "YTDLP_MAX_SECONDS": "120",
        "YTDLP_MAX_FILESIZE_BYTES": "1000000",
    }.items():
        monkeypatch.setenv(name, value)

    settings = Settings.from_env()
    assert settings.enable_ytdlp_fallback is False
    assert settings.ytdlp_timeout_seconds == 45
    assert settings.ytdlp_max_seconds == 120
    assert settings.ytdlp_max_filesize_bytes == 1000000


def test_stalled_album_provider_leaves_time_for_song_lookup(monkeypatch):
    async def stall(*args):
        await asyncio.Event().wait()

    monkeypatch.setattr(previews, "_itunes_tracks", stall)
    monkeypatch.setattr(previews, "ALBUM_LOOKUP_SECONDS", 0.08)
    monkeypatch.setattr(previews, "decode_audio", AsyncMock(return_value=b"clip"))
    spawn = AsyncMock(side_effect=AssertionError("Unexpected yt-dlp"))
    monkeypatch.setattr(asyncio, "create_subprocess_exec", spawn)

    def handler(request):
        if request.url.path == "/search/track":
            return httpx.Response(200, json={"data": [
                {"title": "Song", "artist": {"name": "Artist"}, "preview": DEEZER_CLIP},
            ]})
        if str(request.url) == DEEZER_CLIP:
            return httpx.Response(200)
        return empty_catalog(request)

    assert fetch(handler, ["Song"], settings=Settings("unused")) == [b"clip"]
    spawn.assert_not_awaited()


def test_repeated_cancellation_during_spawn_and_reap_is_shielded(monkeypatch):
    async def run():
        started = asyncio.Event()
        finish_spawn = asyncio.Event()
        reaping = asyncio.Event()
        finish_reap = asyncio.Event()

        async def communicate():
            reaping.set()
            await finish_reap.wait()
            return b"", b""

        process = AsyncMock(pid=12345, communicate=AsyncMock(side_effect=communicate))

        async def spawn(*args, **kwargs):
            started.set()
            await finish_spawn.wait()
            return process

        def kill(pid, sig):
            assert (pid, sig) == (process.pid, signal.SIGKILL)
            process.returncode = -sig

        monkeypatch.setattr(asyncio, "create_subprocess_exec", spawn)
        monkeypatch.setattr(previews.os, "killpg", kill)
        task = asyncio.create_task(previews._run_process(
            "yt-dlp", stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL,
        ))
        await asyncio.wait_for(started.wait(), timeout=1)
        task.cancel()
        await asyncio.sleep(0)
        task.cancel()
        await asyncio.sleep(0)
        assert not task.done()
        finish_spawn.set()
        await asyncio.wait_for(reaping.wait(), timeout=1)
        task.cancel()
        await asyncio.sleep(0)
        assert not task.done()
        finish_reap.set()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert process.returncode == -signal.SIGKILL
        process.communicate.assert_awaited_once()

    asyncio.run(run())


def test_key_preserves_kana_voicing_and_non_latin_marks():
    assert previews._key("か") != previews._key("が")
    assert previews._key("が") == previews._key("か\u3099")
    assert previews._key("は") != previews._key("ぱ")
    assert previews._key("م") != previews._key("مُ")
    assert previews._key("João") == previews._key("Joao")


@pytest.mark.parametrize("us_previews", [[], ["", "https://outside.example/untrusted"]])
def test_itunes_tries_japan_when_us_release_has_no_usable_urls(monkeypatch, us_previews):
    monkeypatch.setattr(previews, "decode_audio", AsyncMock(return_value=b"clip"))
    lookups = []

    def handler(request):
        params = request.url.params
        if request.url.path == "/search":
            return httpx.Response(200, json={"results": [
                {"collectionId": 1, "collectionName": "Album", "artistName": "Artist"},
            ]})
        if request.url.path == "/lookup":
            lookups.append((params["country"], params["id"]))
            return httpx.Response(200, json={"results": [
                {"kind": "song", "trackName": "Song", "previewUrl": preview}
                for preview in (us_previews if params["country"] == "US" else [APPLE_CLIP])
            ]})
        assert str(request.url) == APPLE_CLIP
        return httpx.Response(200)

    assert fetch(handler, ["Song"]) == [b"clip"]
    assert lookups == [("US", "1"), ("JP", "1")]


@pytest.mark.parametrize("album", [
    "Greatest Hits", "Best Of", "Essentials", "Anthology", "Live at Somewhere", "Unplugged", "Self-Titled",
    "The Ultimate Collection", "The Complete Sessions", "Recordings - Complete", "Gold", "Platinum",
    "Definitive Recordings",
])
def test_song_without_matching_performer_rejects_generic_releases(album):
    song = previews.Song("Distinguished Song", "Various Artists", album, APPLE_CLIP)
    assert not previews._song_matches(song, album, "Artist", "distinguished song")
    assert not previews._song_matches(song, album, "", "distinguished song")
    assert not previews._song_matches(song, album, None, "distinguished song")


@pytest.mark.parametrize("performer,collection", [("Different Artist", "Sidewalk Stories"),
                                                   (None, "Sidewalk Stories"),
                                                   ("Various Artists", "Sidewalk Stories - EP")])
def test_song_requires_matching_performer_or_exact_various_artists_release(performer, collection):
    song = previews.Song("Distinguished Song", performer, collection, APPLE_CLIP)
    assert not previews._song_matches(song, "Sidewalk Stories", "Artist", "distinguished song")


def test_song_match_recognizes_featured_track_credit():
    song = previews.Song("Intro (feat. Artist)", "Different Artist", "Some Other Album", APPLE_CLIP)
    assert previews._song_matches(song, "Greatest Hits", "Artist", "intro")


@pytest.mark.parametrize("failure", [429, 503, "http timeout", "stage timeout", "protocol", "transport"])
@pytest.mark.parametrize("phase", ["album", "song"])
def test_transient_catalog_failure_suppresses_youtube(monkeypatch, failure, phase):
    attempts = []
    youtube = AsyncMock()
    monkeypatch.setattr(previews, "_youtube_clip", youtube)
    monkeypatch.setattr(previews, "ITUNES_REQUEST_INTERVAL_SECONDS", 0)
    if failure == "stage timeout":
        monkeypatch.setattr(previews, "ALBUM_LOOKUP_SECONDS", 0.12)

    async def handler(request):
        params = request.url.params
        if request.url.host == "itunes.apple.com":
            attempts.append(params["entity"])
            if params.get("entity") == phase:
                if failure == "http timeout":
                    raise httpx.ReadTimeout("stalled catalog", request=request)
                if failure == "protocol":
                    raise httpx.RemoteProtocolError("disconnected catalog", request=request)
                if failure == "transport":
                    raise httpx.TransportError("unavailable catalog", request=request)
                if failure == "stage timeout":
                    await asyncio.Event().wait()
                return httpx.Response(failure, headers={"Retry-After": "90"} if failure == 429 else {})
        return empty_catalog(request)

    with pytest.raises(previews.PreviewCatalogUnavailable) as exc:
        fetch(handler, ["Song"], settings=Settings("unused"))
    assert phase in attempts
    if failure == 429:
        assert attempts.count(phase) == 1
        assert "HTTP 429" in str(exc.value)
    assert exc.value.retry_after == (90 if failure == 429 else 0)
    youtube.assert_not_awaited()


@pytest.mark.parametrize("status", [429, 503])
def test_preview_download_rate_limit_uses_http_date_for_retry(monkeypatch, status):
    monkeypatch.setattr(previews, "time", lambda: 1_700_000_000)
    monkeypatch.setattr(previews, "ITUNES_REQUEST_INTERVAL_SECONDS", 0)
    monkeypatch.setattr(previews, "_itunes_tracks", AsyncMock(return_value=[("Song", APPLE_CLIP)]))
    youtube = AsyncMock()
    monkeypatch.setattr(previews, "_youtube_clip", youtube)

    def handler(request):
        if str(request.url) == APPLE_CLIP:
            return httpx.Response(status, headers={"Retry-After": "Tue, 14 Nov 2023 22:15:00 GMT"})
        assert request.url.host != "itunes.apple.com"
        return empty_catalog(request)

    with pytest.raises(previews.PreviewCatalogUnavailable) as exc:
        fetch(handler, ["Song"], settings=Settings("unused"))
    assert exc.value.retry_after == 100
    youtube.assert_not_awaited()


def test_itunes_song_searches_are_deduplicated_capped_and_paced(monkeypatch):
    interval = 0.015
    monkeypatch.setattr(previews, "ITUNES_REQUEST_INTERVAL_SECONDS", interval)
    requests = []

    def handler(request):
        if request.url.host == "itunes.apple.com":
            params = request.url.params
            requests.append((params["entity"], params["country"], params["term"], asyncio.get_running_loop().time()))
        return empty_catalog(request)

    assert fetch(handler, ["First", "First\u200b", "Second", "Third", "Fourth"], 5) == []
    song_queries = [(country, term) for entity, country, term, _ in requests if entity == "song"]
    assert len(song_queries) == len(set(song_queries)) == previews.MAX_ITUNES_SONG_SEARCHES
    times = [time for *_, time in requests]
    assert all(next_time - time >= interval * 0.9 for time, next_time in zip(times, times[1:]))


@pytest.mark.parametrize("variant", [
    "guitar cover", "piano cover", "karaoke", "instrumental", "nightcore", "slowed",
    "reverb", "8D audio", "reaction", "tutorial", "live",
])
def test_youtube_metadata_rejects_variant_even_with_matching_music_metadata(variant):
    video = youtube_entry(title=f"Artist - Song ({variant})", track="Song")
    assert previews._youtube_video({"entries": [video]}, "Album", "Artist", "Song") is None


@pytest.mark.parametrize("overrides", [
    {"duration": 29},
    {"duration": 900},
    {"duration": None},
    {"artist": "Unrelated Artist", "channel": "Unrelated Artist - Topic"},
    {"title": "Another Song"},
    {"id": "https://outside.example/media"},
])
def test_youtube_metadata_rejects_unrelated_or_unusable_candidates(overrides):
    assert previews._youtube_video({"entries": [youtube_entry(**overrides)]}, "Album", "Artist", "Song") is None


def test_youtube_metadata_requires_queried_track_and_allows_expected_live():
    album_video = youtube_entry(id="abcdefghijk", title="Named Concert (Live)", artist="Artist", was_live=True)
    track_video = youtube_entry(
        title="Artist - My Song (Live) [Official Audio]", artist=None, channel="Artist - Topic",
        live_status="was_live",
    )
    assert previews._youtube_video(
        {"entries": [album_video, track_video]}, "Named Concert (Live)", "Artist", "My Song (Live)",
    ) == YOUTUBE_URL
    assert previews._youtube_video({"entries": [album_video]}, "Named Concert (Live)", "Artist", "My Song") is None
    assert previews._youtube_video(
        {"entries": [album_video]}, "Named Concert (Live)", "Artist", None,
    ) == "https://www.youtube.com/watch?v=abcdefghijk"


def test_youtube_self_titled_album_cannot_match_an_artist_prefix():
    video = youtube_entry(title="Artist - Unrelated Track", channel="Artist - Topic")
    assert previews._youtube_video({"entries": [video]}, "Artist", "Artist", "Song") is None


def test_youtube_never_downloads_when_all_search_results_are_rejected(monkeypatch):
    spawn = AsyncMock(return_value=metadata_process(
        youtube_entry(title="Song (guitar cover)", track="Song"),
        youtube_entry(title="Song", artist="Unrelated artist", channel="Unrelated artist - Topic"),
        youtube_entry(title="Another Track", artist="Artist"),
    ))
    monkeypatch.setattr(asyncio, "create_subprocess_exec", spawn)

    assert fetch(empty_catalog, ["Song"], settings=Settings("unused")) == []
    spawn.assert_awaited_once()
    args = spawn.call_args.args
    assert "--dump-single-json" in args and "--skip-download" in args
    assert args[-2:] == ("--", "ytsearch5:Artist Song")


@pytest.mark.parametrize("us_failure", [404, "decode"])
def test_itunes_reserves_japan_attempt_after_us_preview_failures(monkeypatch, us_failure):
    monkeypatch.setattr(previews, "ITUNES_REQUEST_INTERVAL_SECONDS", 0)
    lookups = []
    downloads = []
    limit = previews.MAX_ATTEMPTS_PER_PROVIDER
    tracks = [f"Song {index}" for index in range(limit)]
    japan_url = APPLE_CLIP + "/jp"

    def handler(request):
        url = request.url
        if url.path == "/search":
            return httpx.Response(200, json={"results": [
                {"collectionId": 1, "collectionName": "Album", "artistName": "Artist"},
            ]})
        if url.path == "/lookup":
            country = url.params["country"]
            lookups.append(country)
            rows = [(tracks[0], japan_url)] if country == "JP" else [
                (track, f"{APPLE_CLIP}/us/{index}") for index, track in enumerate(tracks)
            ]
            return httpx.Response(200, json={"results": [
                {"kind": "song", "trackName": track, "previewUrl": preview} for track, preview in rows
            ]})
        assert url.host == "audio-ssl.itunes.apple.com", url
        downloads.append(str(url))
        if str(url) == japan_url:
            return httpx.Response(200, content=b"jp")
        return httpx.Response(404 if us_failure == 404 else 200, content=b"us")

    async def decode(path):
        if path.read_bytes() == b"us":
            raise CalledProcessError(1, "ffmpeg")
        return b"Japanese clip"

    monkeypatch.setattr(previews, "decode_audio", decode)
    assert fetch(handler, tracks) == [b"Japanese clip"]
    assert lookups == ["US", "JP"]
    assert len(downloads) == limit and downloads[-1] == japan_url


@pytest.mark.parametrize("live_fields", [
    {"was_live": True},
    {"live_status": "is_live"},
    {"live_status": "was_live"},
    {"live_status": "is_upcoming"},
])
@pytest.mark.parametrize("track", ["Song", "A Place to Live", "Live Forever"])
def test_youtube_live_metadata_requires_explicit_live_recording(track, live_fields):
    video = youtube_entry(title=track, **live_fields)
    assert previews._youtube_video({"entries": [video]}, "Album", "Artist", track) is None


@pytest.mark.parametrize("artist_fields", [
    {"artist": "Different Artist"},
    {"artist": None, "artists": ["Different Artist"]},
    {"artist": None, "artists": "Different Artist"},
    {"artist": "Different Artist", "artists": ["Artist"]},
    {"artist": "Artist", "artists": ["Different Artist"]},
])
def test_youtube_explicit_artist_conflict_overrides_matching_channel(artist_fields):
    video = youtube_entry(channel="Artist - Topic", uploader="Artist", **artist_fields)
    assert previews._youtube_video({"entries": [video]}, "Album", "Artist", "Song") is None


@pytest.mark.parametrize("variant", [
    "piano cover", "guitar cover", "acoustic cover", "vocal cover", "drum cover",
    "bass cover", "violin cover", "cover by Someone", "cover",
])
def test_youtube_album_named_cover_does_not_allow_cover_videos(variant):
    video = youtube_entry(title=f"Song ({variant})", track="Song")
    assert previews._youtube_video({"entries": [video]}, "The Cover Album", "Artist", "Song") is None


def test_youtube_allows_cover_phrase_explicitly_requested():
    video = youtube_entry(title="Song (Guitar Cover)")
    assert previews._youtube_video({"entries": [video]}, "Album", "Artist", "Song (Guitar Cover)") == YOUTUBE_URL


def test_multi_artist_comma_queries_and_matching():
    queries = previews._search_queries("Carolina Confessions", "Marcus King, The Marcus King Band")
    assert "Marcus King Carolina Confessions" in queries
    assert "The Marcus King Band Carolina Confessions" in queries
    assert previews._artist_matches("The Marcus King Band", "Marcus King, The Marcus King Band")


def test_edition_commentary_ost_and_album_suffixes_match():
    assert previews._title_match_rank("Vessel", "Vessel (with commentary)") == 1
    assert previews._title_match_rank("ionlyfitinyourarms (album)", "ionlyfitinyourarms") == 1
    assert previews._title_match_rank("CONCRETE JUNGLE", "CONCRETE JUNGLE [THE OST]") == 1


def test_one_edit_artist_and_various_artists_and_cross_script_release_matching():
    assert previews._artist_matches("Garnett Silk", "Garnet Silk")
    assert not previews._artist_matches("Abc", "Abd")

    various = [{"title": "Anjunadeep The Yearbook 2025", "artist": {"name": "Various Artists"}}]
    assert previews._pick_best_release(
        various, "title", lambda r: r["artist"]["name"], "Anjunadeep The Yearbook 2025", "Anjunadeep",
    ) is various[0]

    generic = [{"title": "Greatest Hits", "artist": {"name": "Various Artists"}}]
    assert previews._pick_best_release(
        generic, "title", lambda r: r["artist"]["name"], "Greatest Hits", "Anjunadeep",
    ) is None

    cyrillic = [{"title": "Настоящее", "artist": {"name": "Валерий Меладзе"}}]
    assert previews._pick_best_release(
        cyrillic, "title", lambda r: r["artist"]["name"], "Настоящее", "Valery Meladze",
    ) is cyrillic[0]
    assert "Настоящее" in previews._search_queries("Настоящее", "Valery Meladze")

    midori = [{"title": "Shinsekai", "artist": {"name": "Midori"}}]
    assert previews._pick_best_release(
        midori, "title", lambda r: r["artist"]["name"], "shinsekai", "ミドリ",
    ) is midori[0]

