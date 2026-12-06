import json
import os

import numpy as np
import pytest

from embedder.app import models
from embedder.app.config import Settings


def test_mean_pool_weights_tracks_equally_and_normalizes():
    vector = models.mean_pool([np.array([1, 0]), np.array([1, 2])], 2)
    np.testing.assert_allclose(vector, [2 ** -0.5, 2 ** -0.5])
    assert vector.dtype == np.float32


@pytest.mark.parametrize("values", [[], [[0, 0]], [[1]], [[float("nan"), 0]]])
def test_invalid_embeddings_are_rejected(values):
    with pytest.raises(ValueError):
        models.mean_pool(values, 2)


class FakeModel:
    dimensions = 2
    alive = set()

    def __init__(self, settings, **_kwargs):
        self.path = settings.model_cache_dir / "events.jsonl"
        assert not self.alive
        self.alive.add(self.name)
        self.record("load", self.name)

    def record(self, operation, value):
        with self.path.open("a") as output:
            output.write(json.dumps([os.getpid(), operation, value]) + "\n")

    def __del__(self):
        self.alive.discard(self.name)
        self.record("unload", self.name)

    def embed_audio(self, clip):
        self.record("audio", self.name)
        if np.any(clip < 0):
            raise ValueError("bad clip")
        return clip

    def embed_text(self, query):
        self.record("text", query)
        if query == "fail":
            raise ValueError("bad query")
        return np.array([0.0, 1.0])


class FakeEffNet(FakeModel):
    name = "effnet"


class FakeClap(FakeModel):
    name = "clap"


class FakeMert(FakeModel):
    name = "mert"


def configure_fake_inference(settings):
    settings.configure_process()
    assert os.environ["OMP_NUM_THREADS"] == os.environ["MKL_NUM_THREADS"] == "2"
    assert os.nice(0) >= settings.niceness


def install_fake_models():
    # The spawned interpreter imports this module without the parent's monkeypatches.
    models._configure_inference = configure_fake_inference
    models.EffNetEmbedder = FakeEffNet
    models.ClapEmbedder = FakeClap
    models.MertEmbedder = FakeMert


def album_worker(*args):
    install_fake_models()
    models._run_album(*args)


def text_worker(*args):
    install_fake_models()
    models._run_text(*args)


@pytest.fixture
def model_runtime(monkeypatch, tmp_path):
    current_time = [0]
    monkeypatch.setattr(models, "_run_album", album_worker)
    monkeypatch.setattr(models, "_run_text", text_worker)
    monkeypatch.setattr(models, "monotonic", lambda: current_time[0])
    manager = models.Models(Settings("unused", idle_unload_seconds=5, model_cache_dir=tmp_path))

    def events():
        return [json.loads(line) for line in (tmp_path / "events.jsonl").read_text().splitlines()]

    yield manager, events, current_time
    manager.close()


def assert_reaped(pid):
    assert pid != os.getpid()
    with pytest.raises(ProcessLookupError):
        os.kill(pid, 0)


def pcm(samples):
    return np.asarray(samples, dtype="<f4").tobytes()


def test_album_models_load_one_at_a_time_in_a_reaped_child(model_runtime):
    manager, events, _ = model_runtime
    vectors = manager.embed_album([pcm([1, 0]), pcm([1, 2])])
    np.testing.assert_allclose(vectors, [[2 ** -0.5, 2 ** -0.5]] * 3)
    history = events()
    assert [tuple(event[1:]) for event in history] == [
        (operation, name)
        for name in ("effnet", "clap", "mert")
        for operation in ("load", "audio", "audio", "unload")
    ]
    pid, = {event[0] for event in history}
    assert_reaped(pid)
    assert not manager.loaded_models

    manager.embed_album([pcm([1, 1])])
    second_pid, = {event[0] for event in events()[len(history):]}
    assert second_pid != pid
    assert_reaped(second_pid)


def test_text_worker_reuses_model_and_is_reaped_at_idle(model_runtime):
    manager, events, current_time = model_runtime
    assert manager.embed_text("warm") == [0, 1]
    current_time[0] = 4
    assert manager.embed_text("soft") == [0, 1]
    current_time[0] = 8
    manager.unload_idle()
    history = events()
    pid, = {event[0] for event in history}
    os.kill(pid, 0)
    assert manager.loaded_models == ("clap",)
    assert [tuple(event[1:]) for event in history] == [
        ("load", "clap"), ("text", "warm"), ("text", "soft"),
    ]

    current_time[0] = 9
    manager.unload_idle()
    assert_reaped(pid)
    assert not manager.loaded_models
    assert manager.embed_text("new worker") == [0, 1]
    new_pid = events()[-1][0]
    assert new_pid != pid
    manager.close()
    assert_reaped(new_pid)


def test_album_reaps_text_worker_and_reaps_failed_album_worker(model_runtime):
    manager, events, _ = model_runtime
    manager.embed_text("warm")
    text_pid = events()[0][0]

    with pytest.raises(RuntimeError, match="bad clip"):
        manager.embed_album([pcm([-1, -1])])

    album_pid = events()[-1][0]
    assert album_pid != text_pid
    assert_reaped(text_pid)
    assert_reaped(album_pid)
    assert not manager.loaded_models
    assert manager.embed_text("warm again") == [0, 1]


def test_failed_text_worker_is_reaped_and_next_request_restarts_it(model_runtime):
    manager, events, _ = model_runtime
    with pytest.raises(RuntimeError, match="bad query"):
        manager.embed_text("fail")

    text_pid = events()[0][0]
    assert_reaped(text_pid)
    assert not manager.loaded_models
    assert manager.embed_text("try again") == [0, 1]
    assert events()[-1][0] != text_pid
