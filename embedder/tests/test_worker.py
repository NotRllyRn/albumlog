from unittest.mock import AsyncMock, MagicMock
from uuid import uuid4

import pytest

from embedder.app import previews, worker
from embedder.app.config import Settings


@pytest.fixture
def queue(monkeypatch):
    db = MagicMock()
    conn = db.connect.return_value.__enter__.return_value
    statements = []
    album_id = uuid4()
    job = {"id": uuid4(), "payload": {"albumId": str(album_id)}, "attempts": 1}
    results = {
        worker.CLAIM_JOB: job,
        worker.FETCH_ALBUM: {"title": "Album", "artist": "Artist"},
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
    model.embed_album.return_value = tuple([1.0] * size for size in (1280, 512, 768))
    consumer = worker.Worker(Settings("unused"), model)
    return consumer, conn, statements, results, job, album_id


def test_claim_and_complete_audio_job(queue):
    consumer, conn, statements, _, job, album_id = queue
    assert consumer.process_next()
    statements_by_sql = dict(statements)
    assert "FOR UPDATE SKIP LOCKED" in worker.CLAIM_JOB
    assert "type = 'embed_audio'" in worker.CLAIM_JOB
    assert "run_after <= now()" in worker.CLAIM_JOB
    assert statements_by_sql[worker.CLAIM_JOB] == (3,)
    assert statements[2] == ("SELECT pg_advisory_lock(hashtextextended(%s, 0))", (str(job["id"]),))
    assert statements_by_sql[worker.FETCH_ALBUM] == (album_id,)
    assert previews.fetch_previews.call_args.args[1:] == ("Album", "Artist", ["Track 1", "Track 2"], 5)
    assert statements_by_sql[worker.COMPLETE_JOB] == (job["id"], 1)
    saved = statements_by_sql[worker.SAVE_VECTORS]
    assert [vector.count("1.0") for vector in saved[:3]] == [1280, 512, 768]
    assert saved[3] == album_id
    assert conn.transaction.call_count == 2


@pytest.mark.parametrize("attempt,status,delay", [(1, "pending", 30), (2, "pending", 60), (3, "failed", 0)])
def test_failed_job_uses_backoff_then_terminal_status(queue, attempt, status, delay):
    consumer, _, statements, _, job, _ = queue
    job["attempts"] = attempt
    consumer.models.embed_album.side_effect = ValueError("bad audio")
    assert consumer.process_next()
    assert statements[-1] == (worker.FAIL_JOB, (status, "ValueError: bad audio", delay, job["id"], attempt))
    assert not {worker.COMPLETE_JOB, worker.SAVE_VECTORS}.intersection(dict(statements))


def test_no_due_jobs_exits_once(queue):
    consumer, _, statements, results, _, _ = queue
    results[worker.CLAIM_JOB] = None
    consumer.drain()
    assert [sql for sql, _ in statements] == [worker.RECOVER_JOBS, worker.CLAIM_JOB]
    consumer.models.embed_album.assert_not_called()


def test_no_previews_retries(queue):
    consumer, _, statements, _, _, _ = queue
    previews.fetch_previews.return_value = []
    assert consumer.process_next()
    assert "No usable iTunes or Deezer previews" in dict(statements)[worker.FAIL_JOB][1]
    consumer.models.embed_album.assert_not_called()


def test_invalid_payload_is_a_failed_attempt(queue):
    consumer, _, statements, _, job, _ = queue
    job["payload"] = {}
    assert consumer.process_next()
    assert "payload.albumId" in dict(statements)[worker.FAIL_JOB][1]
    assert worker.FETCH_ALBUM not in dict(statements)
