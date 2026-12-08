import asyncio
import os
from pathlib import Path
from unittest.mock import AsyncMock
from uuid import uuid4

import httpx
import psycopg
import pytest
from psycopg.rows import dict_row

from embedder.app import previews, stored_previews
from embedder.app.config import Settings


def test_transcodes_to_48k_opus_and_cleans_up(tmp_path, monkeypatch):
    source = tmp_path / "source"
    source.write_bytes(b"provider audio")

    async def ffmpeg(*command, stdin, **_options):
        assert command[0] == "ffmpeg"
        assert command[command.index("-i") + 1] == "pipe:0"
        assert command[command.index("-t") + 1] == "30"
        assert command[-11:-1] == ("-c:a", "libopus", "-b:a", "48k", "-vbr", "on", "-application", "audio", "-f", "webm")
        assert stdin.read() == b"provider audio"
        Path(command[-1]).write_bytes(b"opus")

    monkeypatch.setattr(previews, "_run_process", ffmpeg)

    async def transcode():
        async with stored_previews._transcode(source, tmp_path) as temp:
            assert temp.parent == tmp_path
            assert temp.read_bytes() == b"opus"
            assert temp.stat().st_mode & 0o777 == 0o644
        assert not temp.exists()

    asyncio.run(transcode())


def test_saves_all_matched_tracks_preferring_apple_and_repairs_missing_files(tmp_path, monkeypatch):
    url = os.getenv("ALBUMLOG_TEST_ENRICHMENT_DATABASE_URL")
    if not url:
        pytest.skip("Requires migrated PostgreSQL")

    apple = "https://audio-ssl.itunes.apple.com"
    deezer = "https://cdnt-preview.dzcdn.net"
    catalog = [
        previews.CatalogTrack("INTRO", f"{apple}/first", 1, 1),
        *[previews.CatalogTrack(f"Track {number}", f"{apple}/{number}", 1, number) for number in range(2, 7)],
        previews.CatalogTrack("Intro", f"{apple}/second", 2, 1),
    ]
    monkeypatch.setattr(previews, "_itunes_tracks", AsyncMock(return_value=catalog))
    monkeypatch.setattr(previews, "_deezer_tracks", AsyncMock(return_value=[
        previews.CatalogTrack("Encore", f"{deezer}/encore", 2, 2),
    ]))

    async def ffmpeg(*command, stdin, **_options):
        Path(command[-1]).write_bytes(stdin.read())

    monkeypatch.setattr(previews, "_run_process", AsyncMock(side_effect=ffmpeg))
    downloads = []

    def respond(request):
        downloads.append(str(request.url))
        return httpx.Response(200, content=request.url.path.encode())

    with psycopg.connect(url, row_factory=dict_row) as conn, conn.transaction(force_rollback=True):
        album_id, queued_id, hidden_id = (
            conn.execute("INSERT INTO albums (slug, title, status, hidden) VALUES (%s, 'Album', %s, %s) RETURNING id",
                         (str(uuid4()), status, hidden)).fetchone()["id"]
            for status, hidden in (("reviewed", False), ("listen_to", False), ("reviewed", True))
        )
        tracks = [("Intro", 1, 1), *[(f"Track {n}", 1, n) for n in range(2, 7)], ("Intro", 2, 1), ("Encore", 2, 2)]
        track_ids = [conn.execute(
            "INSERT INTO tracks (album_id, title, disc_number, track_number) VALUES (%s, %s, %s, %s) RETURNING id",
            (album_id, *track),
        ).fetchone()["id"] for track in tracks]
        conn.execute("INSERT INTO tracks (album_id, title, track_number) VALUES (%s, 'Intro', 1), (%s, 'Intro', 1)",
                     (queued_id, hidden_id))
        eligible = {row["id"] for row in conn.execute(stored_previews.BACKFILL_ALBUMS)}
        assert album_id in eligible and queued_id not in eligible and hidden_id not in eligible

        existing = tmp_path / f"{track_ids[1]}.webm"
        existing.write_bytes(b"previous encode")
        lost = f"{track_ids[2]}.webm"
        conn.execute("UPDATE tracks SET preview_url = %s WHERE id = %s", (f"/api/previews/{lost}", track_ids[2]))

        async def save():
            async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
                settings = Settings(url, previews_dir=tmp_path)
                for excluded in (queued_id, hidden_id):
                    assert await stored_previews.save_album_previews(conn, client, settings, excluded, "Album", "Artist", {}, {}) is None
                assert await stored_previews.save_album_previews(conn, client, settings, album_id, "Album", "Artist", {}, {}) == 8
                assert await stored_previews.save_album_previews(conn, client, settings, album_id, "Album", "Artist", {}, {}) is None

        asyncio.run(save())
        assert downloads == [f"{apple}/{part}" for part in ("first", 3, 4, 5, 6, "second")] + [f"{deezer}/encore"]
        assert existing.read_bytes() == b"previous encode"
        assert (tmp_path / f"{track_ids[6]}.webm").read_bytes() == b"/second"
        assert len(list(tmp_path.iterdir())) == len(tracks)
        stored = conn.execute(stored_previews.FETCH_TRACKS, (album_id,)).fetchall()
        assert [row["preview_url"] for row in stored] == [f"/api/previews/{id}.webm" for id in track_ids]
