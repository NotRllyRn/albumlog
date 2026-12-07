import asyncio
from pathlib import Path
from subprocess import CalledProcessError
from unittest.mock import AsyncMock

import httpx
import pytest

from embedder.app import previews

APPLE_CLIP = "https://audio-ssl.itunes.apple.com/a"
DEEZER_CLIP = "https://cdnt-preview.dzcdn.net/b"


def fetch(handler, tracks, limit=1):
    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await previews.fetch_previews(client, "Album", "Artist", tracks, limit)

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

    monkeypatch.setattr(previews, "_decode", decode)
    clips = fetch(handler, ["TRACK"])

    assert len(clips) == 1
    assert clips[0] == (b"apple clip" if apple_status == 200 else b"deezer clip")
    assert ("api.deezer.com/search/album" in requests) == (apple_status != 200)
    assert temp_paths
    assert all(not path.exists() and not path.parent.exists() for path in temp_paths)


def test_deezer_catalog_supplies_track_names_without_local_tracks(monkeypatch):
    monkeypatch.setattr(previews, "_itunes_tracks", AsyncMock(return_value=[]))
    monkeypatch.setattr(previews, "_deezer_tracks", AsyncMock(return_value=[("Track", DEEZER_CLIP)]))
    monkeypatch.setattr(previews, "_decode", AsyncMock(return_value=b"clip"))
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
    monkeypatch.setattr(previews, "_decode", AsyncMock(return_value=b"clip"))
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

    monkeypatch.setattr(previews, "_decode", decode)
    assert fetch(handler, tracks, 2) == [b"1", b"2"]
    assert requested == [0, 4, 1, 2]


def test_limits_attempts_even_when_both_catalogs_have_more_tracks(monkeypatch):
    budget = previews.MAX_ATTEMPTS_PER_PROVIDER
    tracks = [f"Track {i}" for i in range(budget + 5)]
    for provider, url in (("_itunes_tracks", APPLE_CLIP), ("_deezer_tracks", DEEZER_CLIP)):
        catalog = [(track, f"{url}/{i}") for i, track in enumerate(tracks)]
        monkeypatch.setattr(previews, provider, AsyncMock(return_value=catalog))
    requests = []

    def handler(request):
        requests.append(request.url.host)
        return httpx.Response(404)

    assert fetch(handler, tracks) == []
    assert requests == ["audio-ssl.itunes.apple.com"] * budget + ["cdnt-preview.dzcdn.net"] * budget


@pytest.mark.parametrize("declares_length", [True, False])
def test_catalog_rejects_oversize_bodies_and_falls_back(monkeypatch, declares_length):
    # The valid JSON prefix would otherwise look like a successful empty iTunes lookup.
    stream = Chunks(b'{"results":[]}', b" " * 1024, b"never read")
    monkeypatch.setattr(previews, "MAX_CATALOG_BYTES", 1024)
    deezer = AsyncMock(return_value=[("Track", DEEZER_CLIP)])
    monkeypatch.setattr(previews, "_deezer_tracks", deezer)
    monkeypatch.setattr(previews, "_decode", AsyncMock(return_value=b"clip"))
    headers = {"Content-Length": "2048"} if declares_length else {}

    def handler(request):
        if request.url.host == "itunes.apple.com":
            assert request.headers["accept-encoding"] == "identity"
            return httpx.Response(200, headers=headers, stream=stream)
        assert str(request.url) == DEEZER_CLIP
        return httpx.Response(200)

    assert len(fetch(handler, ["Track"])) == 1
    assert stream.read == ([] if declares_length else list(stream.chunks[:2]))
    assert stream.closed


def test_deezer_stops_paging_and_keeps_previews_from_capped_pages(monkeypatch):
    monkeypatch.setattr(previews, "_itunes_tracks", AsyncMock(return_value=[]))
    monkeypatch.setattr(previews, "_decode", AsyncMock(return_value=b"clip"))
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
    deezer = AsyncMock()
    monkeypatch.setattr(previews, "_deezer_tracks", deezer)
    monkeypatch.setattr(previews, "_decode", AsyncMock(return_value=b"clip"))

    def handler(request):
        if str(request.url) == APPLE_CLIP:
            return httpx.Response(200)
        return httpx.Response(200, stream=stream)

    assert len(fetch(handler, ["First", "Second"], 2)) == 1
    assert stream.closed
    deezer.assert_not_awaited()


def test_decode_cancellation_kills_and_reaps_ffmpeg(monkeypatch, tmp_path):
    async def run():
        started = asyncio.Event()

        class Decoder:
            returncode = None
            reaped = False

            async def communicate(self):
                started.set()
                if self.returncode is None:
                    await asyncio.Event().wait()
                self.reaped = True
                return b"", b""

            def kill(self):
                self.returncode = -9

        decoder = Decoder()
        monkeypatch.setattr(asyncio, "create_subprocess_exec", AsyncMock(return_value=decoder))
        task = asyncio.create_task(previews._decode(tmp_path / "preview"))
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

    monkeypatch.setattr(previews, "_decode", AsyncMock(return_value=b"clip"))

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

