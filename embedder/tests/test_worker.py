import asyncio
import json
import os
import signal
import sys
from contextlib import nullcontext
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock
from uuid import uuid4

import httpx
import psycopg
import pytest
from psycopg.rows import dict_row

from embedder.app import models, previews, stored_previews, worker
from embedder.app.config import Settings
from embedder.app.models import AlbumEmbedding


@pytest.fixture
def queue(monkeypatch):
    db = MagicMock()
    conn = db.connect.return_value.__enter__.return_value
    statements = []
    album_id = uuid4()
    job = {"id": uuid4(), "payload": {"albumId": str(album_id)}, "attempts": 1}
    results = {
        worker.CLAIM_JOB: job,
        worker.FETCH_ALBUM: {"title": "Album", "artist": "Artist", "audio_source_url": None,
                             "status": "listen_to", "hidden": False},
        worker.LOCK_AUDIO_SOURCE: {"audio_source_url": None},
        worker.FETCH_TRACKS: [],
    }

    def execute(sql, args=()):
        statements.append((sql, args))
        result = MagicMock()
        result.fetchone.return_value = results.get(sql)
        result.__iter__.return_value = iter(results.get(sql, [])) if sql == worker.FETCH_TRACKS else iter([])
        result.rowcount = 1
        return result

    conn.execute.side_effect = execute
    db.Error = psycopg.Error
    monkeypatch.setattr(worker, "psycopg", db)
    monkeypatch.setattr(previews, "fetch_previews", AsyncMock(return_value=[b"clip"]))
    model = MagicMock()
    model.embed_album_with_genres.return_value = AlbumEmbedding(
        tuple([1.0] * size for size in (1280, 512)), [],
    )
    consumer = worker.Worker(Settings("unused"), model)
    return consumer, conn, statements, results, job, album_id


def test_claim_and_complete_audio_job(queue):
    consumer, conn, statements, _, job, album_id = queue
    assert consumer.process_next()
    statements_by_sql = dict(statements)
    assert "FOR UPDATE OF jobs SKIP LOCKED" in worker.CLAIM_JOB
    assert "type = 'embed_audio'" in worker.CLAIM_JOB
    assert "run_after <= now()" in worker.CLAIM_JOB
    assert statements_by_sql[worker.CLAIM_JOB] == (3,)
    assert statements[2] == ("SELECT pg_advisory_lock(hashtextextended(%s, 0))", (str(job["id"]),))
    assert statements_by_sql[worker.FETCH_ALBUM] == (album_id,)
    assert previews.fetch_previews.call_args.args[1:] == ("Album", "Artist", [], 5)
    assert previews.fetch_previews.call_args.kwargs == {
        "settings": consumer.settings, "provider_cooldown_until": consumer._provider_cooldown_until,
        "album_catalogs": None,
    }
    assert statements_by_sql[worker.COMPLETE_JOB] == (job["id"], 1)
    saved = statements_by_sql[worker.SAVE_VECTORS]
    assert [vector.count("1.0") for vector in saved[:2]] == [1280, 512]
    assert saved[2] == album_id
    assert conn.transaction.call_count == 2


@pytest.mark.parametrize("status,hidden,stores", [
    ("reviewed", False, True), ("pending_review", False, True), ("in_progress", False, True),
    ("listen_to", False, True), ("reviewed", True, False),
])
def test_manual_source_only_stores_previews_for_logged_visible_albums(queue, monkeypatch, status, hidden, stores):
    consumer, conn, _, results, _, album_id = queue
    url = "https://www.youtube.com/watch?v=abc123DEF_9"
    results[worker.FETCH_ALBUM].update(status=status, hidden=hidden, audio_source_url=url)
    results[worker.LOCK_AUDIO_SOURCE]["audio_source_url"] = url
    monkeypatch.setattr(previews, "fetch_youtube_url", AsyncMock(return_value=b"clip"))
    save = AsyncMock()
    monkeypatch.setattr(consumer, "_save_previews", save)

    assert consumer.process_next()
    consumer.models.embed_album_with_genres.assert_called_once_with([b"clip"])
    if stores:
        save.assert_awaited_once_with(conn, album_id, results[worker.FETCH_ALBUM], {})
    else:
        save.assert_not_awaited()


def track_row(title, track_number, disc_number=1):
    return {"id": uuid4(), "title": title, "disc_number": disc_number, "track_number": track_number, "preview_url": None}


@pytest.mark.parametrize("status", ["listen_to", "reviewed"])
def test_embeds_and_saves_all_matched_tracks_in_track_order(queue, monkeypatch, tmp_path, status):
    consumer, _, statements, results, _, album_id = queue
    consumer.settings = Settings("unused", previews_dir=tmp_path)
    results[worker.FETCH_ALBUM]["status"] = status
    rows = [track_row("Intro", 1), track_row("Cached", 2), *[
        track_row(f"Song {number}", number) for number in range(3, 8)
    ], track_row("Intro", 1, 2), track_row("Unmatched", 2, 2)]
    results[worker.FETCH_TRACKS] = rows
    (tmp_path / f"{rows[1]['id']}.webm").write_bytes(b"stored")

    apple = "https://audio-ssl.itunes.apple.com"
    itunes = AsyncMock(return_value=[
        previews.CatalogTrack(row["title"].upper(), f"{apple}/{index}", row["disc_number"], row["track_number"])
        for index, row in enumerate(rows[:-1])
    ])
    monkeypatch.setattr(previews, "_itunes_tracks", itunes)
    monkeypatch.setattr(previews, "_deezer_tracks", AsyncMock(return_value=[]))

    async def download(_client, url, path):
        path.write_bytes(url.removeprefix(f"{apple}/").encode())

    download = AsyncMock(side_effect=download)
    monkeypatch.setattr(previews, "_download", download)
    monkeypatch.setattr(previews, "decode_audio", AsyncMock(side_effect=lambda path: path.read_bytes()))
    publish = AsyncMock(return_value=True)
    monkeypatch.setattr(stored_previews, "publish_preview", publish)
    track_vectors = tuple(([index / 10], [index / 20]) for index in range(len(rows) - 1))
    consumer.models.embed_album_with_genres.return_value.track_vectors = track_vectors

    assert consumer.process_next()
    consumer.models.embed_album_with_genres.assert_called_once_with([b"0", b"stored", b"2", b"3", b"4", b"5", b"6", b"7"])
    assert [call.args[1] for call in download.await_args_list] == [f"{apple}/{n}" for n in (0, 2, 3, 4, 5, 6, 7)]
    assert publish.await_count == len(rows) - 1
    previews.fetch_previews.assert_not_awaited()
    assert [
        args for sql, args in statements if sql == worker.SAVE_TRACK_VECTORS
    ] == [
        (str(effnet), str(clap), row["id"], album_id, row["title"], row["disc_number"], row["track_number"])
        for row, (effnet, clap) in zip(rows, track_vectors)
    ]


def test_only_uses_local_audio_if_every_track_is_cached(queue, monkeypatch, tmp_path):
    consumer, _, statements, results, _, _ = queue
    consumer.settings = Settings("unused", previews_dir=tmp_path)
    row = track_row("Stored Song", 1)
    results[worker.FETCH_TRACKS] = [row]
    track_file = tmp_path / f"{row['id']}.webm"
    track_file.write_bytes(b"cached")
    model = consumer.models.embed_album_with_genres
    model.return_value.track_vectors = (([1.0], [1.0]),)
    monkeypatch.setattr(previews, "decode_audio", AsyncMock(return_value=b"local clip"))
    download = AsyncMock()
    monkeypatch.setattr(stored_previews, "download_track_previews", download)

    assert consumer.process_next()
    model.assert_called_once_with([b"local clip"])
    previews.decode_audio.assert_awaited_once_with(track_file)
    download.assert_not_awaited()
    previews.fetch_previews.assert_not_awaited()
    assert worker.SAVE_TRACK_VECTORS in dict(statements)


@pytest.mark.parametrize("attempt,status,delay", [(1, "pending", 30), (2, "pending", 60), (3, "failed", 0)])
def test_failed_job_uses_backoff_then_terminal_status(queue, attempt, status, delay):
    consumer, _, statements, _, job, _ = queue
    job["attempts"] = attempt
    consumer.models.embed_album_with_genres.side_effect = ValueError("bad audio")
    assert consumer.process_next()
    assert statements[-1] == (worker.FAIL_JOB, (status, "ValueError: bad audio", delay, job["id"], attempt))
    assert not {worker.COMPLETE_JOB, worker.SAVE_VECTORS}.intersection(dict(statements))


def test_no_due_jobs_exits_once(queue):
    consumer, _, statements, results, _, _ = queue
    results[worker.CLAIM_JOB] = None
    consumer.drain()
    assert [sql for sql, _ in statements] == [worker.RECOVER_JOBS, worker.CLAIM_JOB]
    consumer.models.embed_album_with_genres.assert_not_called()


def test_no_previews_retries_after_falling_back_to_album_search(queue, monkeypatch):
    consumer, _, statements, results, _, _ = queue
    results[worker.FETCH_TRACKS] = [track_row("Unmatched", 1)]
    monkeypatch.setattr(stored_previews, "download_track_previews", AsyncMock())
    previews.fetch_previews.return_value = []
    assert consumer.process_next()
    assert previews.fetch_previews.call_args.args[1:] == ("Album", "Artist", ["Unmatched"], 5)
    assert "No usable audio was available from the configured providers" in dict(statements)[worker.FAIL_JOB][1]
    consumer.models.embed_album_with_genres.assert_not_called()


def test_manual_youtube_source_is_used_without_catalog_lookup(queue, monkeypatch):
    consumer, _, statements, results, _, _ = queue
    url = "https://www.youtube.com/watch?v=abc123DEF_9"
    results[worker.FETCH_ALBUM]["audio_source_url"] = url
    results[worker.LOCK_AUDIO_SOURCE]["audio_source_url"] = url
    download = AsyncMock(return_value=b"manual clip")
    monkeypatch.setattr(previews, "fetch_youtube_url", download)

    assert consumer.process_next()
    download.assert_awaited_once_with(url, consumer.settings)
    previews.fetch_previews.assert_not_awaited()
    consumer.models.embed_album_with_genres.assert_called_once_with([b"manual clip"])
    assert worker.SAVE_VECTORS in dict(statements)


def test_manual_youtube_error_does_not_fall_back(queue, monkeypatch):
    consumer, _, statements, results, _, _ = queue
    results[worker.FETCH_ALBUM]["audio_source_url"] = "https://www.youtube.com/watch?v=abc123DEF_9"
    monkeypatch.setattr(previews, "fetch_youtube_url", AsyncMock(side_effect=ValueError("Pick another video.")))
    monkeypatch.setattr(stored_previews, "save_album_previews", AsyncMock(return_value=None))

    assert consumer.process_next()
    previews.fetch_previews.assert_not_awaited()
    assert "Pick another video." in dict(statements)[worker.FAIL_JOB][1]
    consumer.models.embed_album_with_genres.assert_not_called()


def test_worker_discards_vectors_when_the_audio_source_changes(queue):
    consumer, _, statements, results, _, _ = queue
    results[worker.LOCK_AUDIO_SOURCE]["audio_source_url"] = "https://www.youtube.com/watch?v=abc123DEF_9"
    assert consumer.process_next()
    assert worker.COMPLETE_JOB in dict(statements)
    assert worker.SAVE_VECTORS not in dict(statements)


@pytest.mark.parametrize("attempt,retry_after,expected", [(1, 120, 120), (2, 10, 60), (3, 120, 0)])
def test_transient_catalog_failure_honors_retry_after(queue, attempt, retry_after, expected):
    consumer, _, statements, _, job, _ = queue
    job["attempts"] = attempt
    previews.fetch_previews.side_effect = previews.PreviewCatalogUnavailable(retry_after)

    assert consumer.process_next()
    status, error, delay, *_ = dict(statements)[worker.FAIL_JOB]
    assert status == ("failed" if attempt == worker.MAX_ATTEMPTS else "pending")
    assert delay == expected and "Preview providers temporarily unavailable" in error
    consumer.models.embed_album_with_genres.assert_not_called()


@pytest.mark.parametrize("status", [429, 503])
@pytest.mark.parametrize("limited_host", ["itunes.apple.com", "api.deezer.com"])
def test_worker_skips_rate_limited_provider_across_jobs_until_retry_after(monkeypatch, status, limited_host):
    now = 1_000.0
    requests = []
    youtube = AsyncMock(return_value=None)
    monkeypatch.setattr(previews, "monotonic", lambda: now)
    monkeypatch.setattr(previews, "ITUNES_REQUEST_INTERVAL_SECONDS", 0)
    monkeypatch.setattr(previews, "_youtube_clip", youtube)

    def handler(request):
        host = request.url.host
        requests.append(host)
        if host == limited_host and now == 1_000:
            return httpx.Response(status, headers={"Retry-After": "90"})
        key = "results" if host == "itunes.apple.com" else "data"
        return httpx.Response(200, json={key: []})

    client_type = httpx.AsyncClient
    transport = httpx.MockTransport(handler)
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kwargs: client_type(transport=transport, **kwargs))
    consumer = worker.Worker(Settings("unused"), MagicMock())
    with pytest.raises(previews.PreviewCatalogUnavailable) as first:
        asyncio.run(consumer._fetch_previews("First Album", "Artist", ["First Song"]))
    assert first.value.retry_after == 90
    assert requests.count(limited_host) == 1

    now += 20
    requests.clear()
    with pytest.raises(previews.PreviewCatalogUnavailable) as second:
        asyncio.run(consumer._fetch_previews("Second Album", "Artist", ["Second Song"]))
    assert second.value.retry_after == 70
    assert set(requests) == {"itunes.apple.com", "api.deezer.com"} - {limited_host}
    youtube.assert_not_awaited()

    now += 70
    requests.clear()
    assert asyncio.run(consumer._fetch_previews("Third Album", "Artist", ["Third Song"])) == []
    assert limited_host in requests
    youtube.assert_awaited_once()


def test_invalid_payload_is_a_failed_attempt(queue):
    consumer, _, statements, _, job, _ = queue
    job["payload"] = {}
    assert consumer.process_next()
    assert "payload.albumId" in dict(statements)[worker.FAIL_JOB][1]
    assert worker.FETCH_ALBUM not in dict(statements)


@pytest.mark.parametrize("unlocked,count", [(False, 0), (True, worker.MAX_AUTO_GENRES)])
def test_audio_genres_skip_locked_or_already_tagged_albums(queue, unlocked, count):
    consumer, _, statements, results, _, album_id = queue
    results[worker.GENRE_STATE] = {"unlocked": unlocked, "genre_count": count}
    consumer.models.embed_album_with_genres.return_value.genres = [("synth-pop", 0.25)]
    assert consumer.process_next()
    assert statements[-1] == (worker.GENRE_STATE, (album_id,))


def test_audio_genres_reuse_canonical_name_and_queue_metadata(queue):
    consumer, _, statements, results, _, album_id = queue
    genre_id = uuid4()
    results[worker.GENRE_STATE] = {"unlocked": True, "genre_count": 1}
    results[worker.CANONICAL_GENRES] = {"names": ["Synth Pop"]}
    results[worker.FIND_GENRE_NAME] = {"id": genre_id}
    consumer.models.embed_album_with_genres.return_value.genres = [("synth-pop", 0.25556)]
    assert consumer.process_next()
    assert statements[-3:] == [
        (worker.FIND_GENRE_NAME, ("Synth Pop",)),
        (worker.INSERT_ALBUM_GENRE, (album_id, genre_id, 0.2556)),
        (worker.QUEUE_METADATA_VECTOR, {"album_id": album_id}),
    ]


def test_audio_genres_skip_empty_keys_and_nonfinite_weights(queue):
    consumer, _, statements, results, _, _ = queue
    results[worker.GENRE_STATE] = {"unlocked": True, "genre_count": 0}
    consumer.models.embed_album_with_genres.return_value.genres = [(" - & ", 0.9), ("House", float("nan"))]
    assert consumer.process_next()
    assert statements[-1] == (worker.CANONICAL_GENRES, ())


def test_audio_genres_resolve_rows_in_slug_order(queue):
    consumer, _, statements, results, _, _ = queue
    results[worker.GENRE_STATE] = {"unlocked": True, "genre_count": 0}
    results[worker.INSERT_GENRE] = {"id": uuid4()}
    consumer.models.embed_album_with_genres.return_value.genres = [("Techno", 0.9), ("House", 0.6)]
    assert consumer.process_next()
    assert [args for sql, args in statements if sql == worker.INSERT_GENRE] == [
        ("house", "House"), ("techno", "Techno"),
    ]


@pytest.fixture
def postgres_url():
    url = os.environ.get("ALBUMLOG_TEST_ENRICHMENT_DATABASE_URL")
    if not url:
        pytest.skip("Requires migrated PostgreSQL")
    return url


@pytest.mark.parametrize("status", ["in_progress", "listen_to"])
@pytest.mark.parametrize("tracklist_ready", [True, False])
def test_claim_waits_for_enrichment_when_an_album_has_no_tracks(postgres_url, status, tracklist_ready):
    with psycopg.connect(postgres_url, row_factory=dict_row) as conn, conn.transaction(force_rollback=True):
        def add_album(status):
            return conn.execute("INSERT INTO albums (slug, title, status) VALUES (%s, 'Album', %s) RETURNING id",
                                (str(uuid4()), status)).fetchone()["id"]

        def add_job(album_id, job_type):
            return conn.execute(
                "INSERT INTO jobs (type, payload) VALUES (%s, jsonb_build_object('albumId', %s::text)) RETURNING id",
                (job_type, album_id),
            ).fetchone()["id"]

        album, ready = add_album(status), add_album("listen_to")
        audio_job = add_job(album, "embed_audio")
        enrichment = add_job(album, "enrich_album")
        ready_job = add_job(ready, "embed_audio")

        assert conn.execute(worker.CLAIM_JOB, (3,)).fetchone()["id"] == ready_job
        assert conn.execute(worker.CLAIM_JOB, (3,)).fetchone() is None
        if tracklist_ready:
            conn.execute("INSERT INTO tracks (album_id, title, track_number) VALUES (%s, 'Track', 1)", (album,))
        else:
            conn.execute("UPDATE jobs SET status = 'failed' WHERE id = %s", (enrichment,))
        assert conn.execute(worker.CLAIM_JOB, (3,)).fetchone()["id"] == audio_job


def test_track_backfill_cli_only_updates_logged_albums_with_local_previews(postgres_url, tmp_path, monkeypatch, caplog):
    settings = Settings(postgres_url, previews_dir=tmp_path)
    track_vectors = ([0.12345678] * 1280, [0.98765432] * 512)
    album_vectors = ([0.25] * 1280, [0.5] * 512)
    model = MagicMock()
    model.embed_album_with_genres.side_effect = lambda clips: AlbumEmbedding(
        album_vectors, [], (track_vectors,) * len(clips),
    )
    monkeypatch.setattr(models, "Models", lambda _settings: model)
    monkeypatch.setattr(Settings, "from_env", lambda: settings)
    monkeypatch.setattr(Settings, "configure_process", lambda self: None)
    monkeypatch.setattr(sys, "argv", ["worker", "--backfill-track-embeddings"])
    monkeypatch.setattr(previews, "decode_audio", AsyncMock(side_effect=lambda path: path.read_bytes()))
    download = AsyncMock()
    monkeypatch.setattr(previews, "_download", download)
    caplog.set_level("INFO")

    with psycopg.connect(postgres_url, row_factory=dict_row) as conn, conn.transaction(force_rollback=True):
        monkeypatch.setattr(worker, "psycopg", SimpleNamespace(connect=lambda *_args, **_kwargs: nullcontext(conn)))

        def add_album(status, hidden=False):
            return conn.execute(
                "INSERT INTO albums (slug, title, status, hidden) VALUES (%s, 'Album', %s, %s) RETURNING id",
                (str(uuid4()), status, hidden),
            ).fetchone()["id"]

        def add_track(album_id, number=1, *, audio=None):
            track = conn.execute(
                "INSERT INTO tracks (album_id, title, track_number) VALUES (%s, 'Song', %s) RETURNING id",
                (album_id, number),
            ).fetchone()["id"]
            if audio is not None:
                (tmp_path / f"{track}.webm").write_bytes(audio)
            return track

        logged = [add_album(status) for status in ("reviewed", "pending_review", "in_progress")]
        queued, hidden, done = add_album("listen_to"), add_album("reviewed", hidden=True), add_album("reviewed")
        expected = [add_track(album_id, audio=b"clip") for album_id in logged]
        skipped = [add_track(album_id, audio=b"skip") for album_id in (queued, hidden)]
        skipped += [add_track(logged[0], 2, audio=b""), add_track(logged[1], 2)]
        already_embedded = [add_track(done, audio=b"done"), add_track(logged[0], 3, audio=b"existing")]
        conn.execute(
            "UPDATE tracks SET effnet_vec = %s::vector, clap_vec = %s::vector WHERE id = ANY(%s)",
            (str(album_vectors[0]), str(album_vectors[1]), already_embedded),
        )

        assert {row["id"] for row in conn.execute(worker.BACKFILL_TRACK_ALBUMS)} == set(logged)
        worker.main()
        worker.main()
        assert model.embed_album_with_genres.call_count == 3
        assert any(call.args[0] == [b"clip", b"existing"] for call in model.embed_album_with_genres.call_args_list)
        assert sum("saved 1 track embeddings" in message for message in caplog.messages) == 3
        assert model.close.call_count == 2
        download.assert_not_awaited()

        for table, ids in [("tracks", expected), ("albums", logged)]:
            saved = conn.execute(f"""
                SELECT vector_dims(effnet_vec) AS effnet_dim, vector_dims(clap_vec) AS clap_dim,
                       (effnet_vec::real[])[1] AS effnet, (clap_vec::real[])[1] AS clap
                FROM {table} WHERE id = ANY(%s)
            """, (ids,)).fetchall()
            effnet, clap = track_vectors if table == "tracks" else album_vectors
            assert saved == [{"effnet_dim": 1280, "clap_dim": 512,
                              "effnet": pytest.approx(effnet[0]), "clap": pytest.approx(clap[0])}] * len(ids)
        assert conn.execute(
            "SELECT count(*) AS count FROM tracks WHERE id = ANY(%s) AND effnet_vec IS NULL AND clap_vec IS NULL",
            (skipped,),
        ).fetchone()["count"] == len(skipped)
        assert conn.execute(
            "SELECT count(*) AS count FROM tracks WHERE id = ANY(%s) AND (effnet_vec::real[])[1] = 0.25",
            (already_embedded,),
        ).fetchone()["count"] == len(already_embedded)


def test_track_backfill_handles_sigterm(monkeypatch, caplog):
    settings = Settings("unused")
    model = MagicMock()
    monkeypatch.setattr(models, "Models", lambda _settings: model)
    monkeypatch.setattr(Settings, "from_env", lambda: settings)
    monkeypatch.setattr(Settings, "configure_process", lambda self: None)
    monkeypatch.setattr(sys, "argv", ["worker", "--backfill-track-embeddings"])
    monkeypatch.setattr(worker.Worker, "backfill_track_embeddings", lambda self: signal.raise_signal(signal.SIGTERM))
    caplog.set_level("INFO")

    previous_handler = signal.getsignal(signal.SIGTERM)
    worker.main()

    model.close.assert_called_once_with()
    assert signal.getsignal(signal.SIGTERM) == previous_handler
    assert "Track embedding backfill stopped" in caplog.messages


def test_fetch_album_prefers_primary_credit(postgres_url):
    with psycopg.connect(postgres_url, row_factory=dict_row) as conn, conn.transaction(force_rollback=True):
        album_id = conn.execute(
            "INSERT INTO albums (slug, title) VALUES (%s, 'Test Album') RETURNING id", (str(uuid4()),),
        ).fetchone()["id"]
        for position, role, name in [(0, "guest", "Guest"), (1, "primary", "Primary")]:
            artist_id = conn.execute(
                "INSERT INTO artists (slug, name) VALUES (%s, %s) RETURNING id", (str(uuid4()), name),
            ).fetchone()["id"]
            conn.execute(
                "INSERT INTO album_artists (album_id, artist_id, position, role) VALUES (%s, %s, %s, %s)",
                (album_id, artist_id, position, role),
            )
        assert conn.execute(worker.FETCH_ALBUM, (album_id,)).fetchone()["artist"] == "Primary"


@pytest.mark.parametrize("job_status", [None, "pending", "running", "completed"])
def test_audio_genre_sql_preserves_metadata_and_deduplicates_jobs(postgres_url, job_status):
    with psycopg.connect(postgres_url, row_factory=dict_row) as conn, conn.transaction(force_rollback=True):
        album_id = conn.execute(
            "INSERT INTO albums (slug, title) VALUES (%s, 'Test Album') RETURNING id", (str(uuid4()),),
        ).fetchone()["id"]
        slug = str(uuid4())
        style = "Test " + slug
        collision_slug = "tech-house-" + slug
        audio_style = "tech house " + slug
        conn.execute(
            """INSERT INTO app_settings (key, value)
               VALUES ('canonical_genres', jsonb_build_object('genres', jsonb_build_array(%s::text)))
               ON CONFLICT (key) DO UPDATE SET value = excluded.value""", (style,),
        )
        genre_id = conn.execute(
            "INSERT INTO genres (slug, name) VALUES (%s, %s) RETURNING id",
            ("test-" + slug, style.upper()),
        ).fetchone()["id"]
        conn.execute(
            "INSERT INTO album_genres (album_id, genre_id, source) VALUES (%s, %s, 'musicbrainz')",
            (album_id, genre_id),
        )
        manual_id = conn.execute(
            "INSERT INTO genres (slug, name) VALUES (%s, 'Manual Genre') RETURNING id", (collision_slug,),
        ).fetchone()["id"]
        conn.execute(
            "INSERT INTO album_genres (album_id, genre_id, source) VALUES (%s, %s, 'manual')", (album_id, manual_id),
        )
        if job_status:
            conn.execute(
                """INSERT INTO jobs (type, status, payload)
                   VALUES ('recompute_metadata_vec', %s, jsonb_build_object('albumId', %s::text))""",
                (job_status, album_id),
            )

        worker.save_audio_genres(conn, album_id, [(style.lower(), 0.5)])
        pending = "SELECT status FROM jobs WHERE type = 'recompute_metadata_vec' AND payload->>'albumId' = %s"
        assert len(conn.execute(pending, (str(album_id),)).fetchall()) == (1 if job_status else 0)

        worker.save_audio_genres(conn, album_id, [(style.lower(), 0.5), (audio_style, 0.22227)])
        for idx in range(3):
            extra_id = conn.execute(
                "INSERT INTO genres (slug, name) VALUES (%s, %s) RETURNING id",
                (f"fill-{idx}-{slug}", f"Fill {idx} {slug}"),
            ).fetchone()["id"]
            conn.execute(
                "INSERT INTO album_genres (album_id, genre_id, source) VALUES (%s, %s, 'discogs')", (album_id, extra_id),
            )
        worker.save_audio_genres(conn, album_id, [("rock", 0.99)])
        rows = conn.execute(
            """SELECT genres.slug, genres.name, album_genres.source, album_genres.weight
               FROM album_genres JOIN genres ON genres.id = genre_id
               WHERE album_id = %s AND album_genres.source <> 'discogs' ORDER BY source""", (album_id,),
        ).fetchall()
        assert rows == [
            {"slug": collision_slug + "-2", "name": audio_style, "source": "discogs_effnet", "weight": pytest.approx(0.2223)},
            {"slug": collision_slug, "name": "Manual Genre", "source": "manual", "weight": 1},
            {"slug": "test-" + slug, "name": style.upper(), "source": "musicbrainz", "weight": 1},
        ]
        statuses = [row["status"] for row in conn.execute(pending, (str(album_id),))]
        expected = ["pending"]
        if job_status in {"completed", "running"}:
            expected.append(job_status)
        assert sorted(statuses) == sorted(expected)


def test_report_backfill_writes_heartbeat_and_swallows_db_errors():
    calls = []

    class FakeConn:
        def execute(self, sql, params):
            calls.append((sql, params))

    worker._report_backfill(FakeConn(), "previews", "running", 42, 100, "420 previews saved")
    assert len(calls) == 1
    sql, (key, raw_json) = calls[0]
    assert sql == worker.REPORT_BACKFILL
    assert key == "backfill:previews"
    payload = json.loads(raw_json)
    assert payload["name"] == "previews"
    assert payload["status"] == "running"
    assert payload["processed"] == 42
    assert payload["total"] == 100
    assert payload["detail"] == "420 previews saved"
    assert "updatedAt" in payload

    class BrokenConn:
        def execute(self, *_args, **_kwargs):
            raise psycopg.OperationalError("boom")

    worker._report_backfill(BrokenConn(), "previews", "running", 1, 10)
