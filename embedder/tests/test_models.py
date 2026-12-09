import json
import os
from contextlib import nullcontext
from threading import Event
from unittest.mock import Mock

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

    def embed_audio_with_activations(self, clip):
        scores = np.zeros(400, dtype=np.float32)
        scores[models.EFFNET_CLASSES.index("Electronic---Synth-pop")] = 0.3 * clip[1]
        return self.embed_audio(clip), scores


class FakeClap(FakeModel):
    name = "clap"

    def embed_audio(self, clip):
        return super().embed_audio(clip)[::-1]


def configure_fake_inference(settings):
    settings.configure_process()
    assert os.environ["OMP_NUM_THREADS"] == os.environ["MKL_NUM_THREADS"] == "2"
    assert os.nice(0) >= settings.niceness


def install_fake_models():
    # The spawned interpreter imports this module without the parent's monkeypatches.
    models._configure_inference = configure_fake_inference
    models.EffNetEmbedder = FakeEffNet
    models.ClapEmbedder = FakeClap


def album_worker(*args):
    install_fake_models()
    models._run_album(*args)


def text_worker(*args):
    install_fake_models()
    models._run_text(*args)


def stalled_worker(connection, *_args):
    with connection:
        connection.send(("loaded", ("test",)))
        Event().wait(60)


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
    result = manager.embed_album_with_genres([pcm([1, 0]), pcm([1, 2])])
    assert result.genres[0][0] == "synth-pop"
    assert result.genres[0][1] == pytest.approx(0.3)
    np.testing.assert_allclose(result.vectors, [[2 ** -0.5, 2 ** -0.5]] * 2)
    np.testing.assert_allclose(result.track_vectors, [
        [[1, 0], [0, 1]],
        [[5 ** -0.5, 2 * 5 ** -0.5], [2 * 5 ** -0.5, 5 ** -0.5]],
    ])
    history = events()
    assert [tuple(event[1:]) for event in history] == [
        (operation, name)
        for name in ("effnet", "clap")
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


@pytest.mark.parametrize("kind", ["album", "text"])
def test_stalled_worker_times_out_and_is_reaped(monkeypatch, kind):
    manager = models.Models(Settings("unused"))
    monkeypatch.setattr(models, f"_run_{kind}", stalled_worker)
    monkeypatch.setattr(models, f"{kind.upper()}_TIMEOUT_SECONDS", 0.2)
    start = manager._start_worker
    pids = []

    def record_pid(*args):
        process, connection = start(*args)
        pids.append(process.pid)
        return process, connection

    monkeypatch.setattr(manager, "_start_worker", record_pid)
    with pytest.raises(TimeoutError, match="Model worker timed out"):
        if kind == "album":
            manager.embed_album([pcm([1, 0])])
        else:
            manager.embed_text("stall")
    assert len(pids) == 1
    assert_reaped(pids[0])
    assert not manager.loaded_models
    assert manager._text_worker is None


def test_effnet_pools_both_outputs_across_batches(monkeypatch):
    monkeypatch.setattr(models, "_resample", lambda audio, rate: audio)
    net = object.__new__(models.EffNetEmbedder)
    net.frame_generator = lambda *args, **kwargs: range(624)
    net.mel = lambda frame: [frame]
    net.session = Mock()
    net.session.run.side_effect = [
        (np.ones((8, 400)), np.ones((8, 1280))),
        (np.zeros((1, 400)), np.zeros((1, 1280))),
    ]
    embedding, scores = net.embed_audio_with_activations(np.ones(1))
    assert embedding.shape == (1280,)
    assert scores.shape == (400,)
    np.testing.assert_allclose(embedding, 8 / 9)
    np.testing.assert_allclose(scores, 8 / 9)
    assert [call.args[0] for call in net.session.run.call_args_list] == [["activations", "embeddings"]] * 2
    assert [call.args[1]["melspectrogram"].shape[0] for call in net.session.run.call_args_list] == [8, 1]


def test_clap_uses_bounded_windows_and_weights_the_last_partial_window():
    clap = object.__new__(models.ClapEmbedder)
    clap.torch = Mock(inference_mode=nullcontext)
    clap.processor = Mock(side_effect=lambda **args: {"length": len(args["audio"])})

    def features(length):
        vector = Mock()
        vector.cpu.return_value.numpy.return_value = np.array([length / models.SAMPLE_RATE])
        return [vector]

    clap.model = Mock()
    clap.model.get_audio_features.side_effect = features
    audio = np.zeros(235 * models.SAMPLE_RATE, dtype=np.float32)
    result = clap.embed_audio(audio)
    np.testing.assert_allclose(result, [(23 * 10 * 10 + 5 * 5) / 235])
    assert [call.kwargs["length"] for call in clap.model.get_audio_features.call_args_list] == [
        10 * models.SAMPLE_RATE,
    ] * 23 + [5 * models.SAMPLE_RATE]


@pytest.mark.parametrize("scores", [
    np.zeros((2, 400)), np.zeros((1, 399)), np.full((1, 400), np.nan), np.full((1, 400), np.inf),
])
def test_effnet_rejects_invalid_batch_activations(monkeypatch, scores):
    monkeypatch.setattr(models, "_resample", lambda audio, rate: audio)
    net = object.__new__(models.EffNetEmbedder)
    net.frame_generator = lambda *args, **kwargs: range(128)
    net.mel = lambda frame: [frame]
    net.session = Mock()
    net.session.run.return_value = (scores, np.ones((1, 1280)))

    with pytest.raises(ValueError, match="finite Discogs-EffNet activations"):
        net.embed_audio_with_activations(np.ones(1))


def test_effnet_rejects_empty_clip_activations():
    with pytest.raises(ValueError, match="finite Discogs-EffNet activations"):
        models.predict_genres(np.empty((0, 400)))


def test_effnet_predictions_rank_deduplicate_and_cap(monkeypatch):
    assert len(models.EFFNET_CLASSES) == len(set(models.EFFNET_CLASSES)) == 400
    assert "Electronic---Synth-pop" in models.EFFNET_CLASSES
    assert "Hip Hop---Boom Bap" in models.EFFNET_CLASSES
    monkeypatch.setattr(models, "EFFNET_CLASSES", (
        "Electronic---Synth-pop", "Rock---Synth Pop", "Hip Hop---Boom Bap",
        "Electronic---House", "Rock---Hard Rock",
    ))
    [first, second, third] = models.predict_genres([[0.4, 0.5, 0.3, 0.15, 0.15], [0.8, 0.5, 0.1, 0.15, 0.15]])
    assert [name for name, _ in (first, second, third)] == ["synth-pop", "boom bap", "house"]
    assert [score for _, score in (first, second, third)] == pytest.approx([0.6, 0.2, 0.15])
    assert models.genre_key(" Ｒ＆Ｂ ") == "r b"
    assert models.genre_key("Drum ’n’ Bass") == "drum and bass"
    assert models.genre_key("Électro") == "électro"
    assert models.genre_key("Ώͅ") == models.genre_key("ῴ")


@pytest.mark.parametrize("score,expected", [(0.079, []), (0.08, ["house"]), (0.149, ["house"]), (0.15, ["house", "techno"])])
def test_effnet_prediction_thresholds(monkeypatch, score, expected):
    monkeypatch.setattr(models, "EFFNET_CLASSES", ("Electronic---House", "Electronic---Techno"))
    assert [name for name, _ in models.predict_genres([[score, score]])] == expected
