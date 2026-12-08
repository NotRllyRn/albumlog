import asyncio
import os
from unittest.mock import AsyncMock, MagicMock
from uuid import uuid4

import httpx
import psycopg
import pytest
from psycopg.rows import dict_row

from embedder.app import previews, worker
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
    }

    def execute(sql, args=()):
        statements.append((sql, args))
        result = MagicMock()
        result.fetchone.return_value = results.get(sql)
        result.__iter__.return_value = iter([{"title": "Track 1"}, {"title": "Track 2"}])
        result.rowcount = 1
        return result

    conn.execute.side_effect = execute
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
    assert previews.fetch_previews.call_args.args[1:] == ("Album", "Artist", ["Track 1", "Track 2"], 5)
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
    ("reviewed", True, False), ("listen_to", False, False),
])
def test_only_logged_visible_albums_store_previews(queue, monkeypatch, status, hidden, stores):
    consumer, conn, _, results, _, album_id = queue
    results[worker.FETCH_ALBUM].update(status=status, hidden=hidden)
    save = AsyncMock()
    monkeypatch.setattr(consumer, "_save_previews", save)

    assert consumer.process_next()
    consumer.models.embed_album_with_genres.assert_called_once_with([b"clip"])
    if stores:
        save.assert_awaited_once_with(conn, album_id, results[worker.FETCH_ALBUM], {})
    else:
        save.assert_not_awaited()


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


def test_no_previews_retries(queue):
    consumer, _, statements, _, _, _ = queue
    previews.fetch_previews.return_value = []
    assert consumer.process_next()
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


@pytest.mark.parametrize("tracklist_ready", [True, False])
def test_claim_waits_for_enrichment_when_a_logged_album_has_no_tracks(postgres_url, tracklist_ready):
    with psycopg.connect(postgres_url, row_factory=dict_row) as conn, conn.transaction(force_rollback=True):
        def add_album(status):
            return conn.execute("INSERT INTO albums (slug, title, status) VALUES (%s, 'Album', %s) RETURNING id",
                                (str(uuid4()), status)).fetchone()["id"]

        def add_job(album_id, job_type):
            return conn.execute(
                "INSERT INTO jobs (type, payload) VALUES (%s, jsonb_build_object('albumId', %s::text)) RETURNING id",
                (job_type, album_id),
            ).fetchone()["id"]

        logged, queued = add_album("in_progress"), add_album("listen_to")
        logged_audio = add_job(logged, "embed_audio")
        logged_enrichment = add_job(logged, "enrich_album")
        queued_audio = add_job(queued, "embed_audio")
        add_job(queued, "enrich_album")

        assert conn.execute(worker.CLAIM_JOB, (3,)).fetchone()["id"] == queued_audio
        assert conn.execute(worker.CLAIM_JOB, (3,)).fetchone() is None
        if tracklist_ready:
            conn.execute("INSERT INTO tracks (album_id, title, track_number) VALUES (%s, 'Track', 1)", (logged,))
        else:
            conn.execute("UPDATE jobs SET status = 'failed' WHERE id = %s", (logged_enrichment,))
        assert conn.execute(worker.CLAIM_JOB, (3,)).fetchone()["id"] == logged_audio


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
