from __future__ import annotations

import gc
import json
from collections.abc import Sequence
from dataclasses import dataclass
from hashlib import sha256
from math import gcd
from multiprocessing import get_context
from multiprocessing.connection import Connection
from multiprocessing.process import BaseProcess
from pathlib import Path
from tempfile import NamedTemporaryFile
from threading import Lock
from time import monotonic
from typing import TYPE_CHECKING
from unicodedata import category, normalize

import httpx

from .config import Settings
from .previews import SAMPLE_RATE

if TYPE_CHECKING:
    import numpy as np

EFFNET_FILE = "discogs-effnet-bsdynamic-1.onnx"
EFFNET_URL = f"https://essentia.upf.edu/models/feature-extractors/discogs-effnet/{EFFNET_FILE}"
EFFNET_SHA256 = "a280825b334797cf677939db8cd5762c0392aedd0ca6415dbc1cd083f045e43c"
CLAP_ID = "laion/clap-htsat-unfused"
CLAP_REVISION = "8fa0f1c6d0433df6e97c127f64b2a1d6c0dcda8a"
SPAWN = get_context("spawn")
ALBUM_TIMEOUT_SECONDS = 600
TEXT_TIMEOUT_SECONDS = 60


EFFNET_CLASSES = tuple(json.loads(Path(__file__).with_name("discogs_effnet_classes.json").read_text(encoding="utf-8")))
MAX_AUDIO_GENRES = 3


@dataclass
class AlbumEmbedding:
    vectors: tuple[list[float], ...]
    genres: list[tuple[str, float]]
    track_vectors: tuple[tuple[list[float], list[float]], ...] = ()
    audio_features: dict | None = None
    track_features: tuple[dict, ...] = ()


def genre_key(name: str) -> str:
    normalized = normalize("NFKD", normalize("NFKC", name).lower())
    key = " ".join("".join(char if category(char)[0] in "LMN" else " " for char in normalized).split())
    key = normalize("NFC", key)
    if key in {"rnb", "r n b", "r and b"}:
        return "r b"
    if key in {"drum bass", "drum n bass"}:
        return "drum and bass"
    return key


def _validate_effnet_activations(activations: np.ndarray, rows: int) -> None:
    import numpy as np

    if (rows == 0 or activations.shape != (rows, len(EFFNET_CLASSES))
            or not np.isfinite(activations).all()):
        raise ValueError("Expected finite Discogs-EffNet activations")


def predict_genres(clip_activations: Sequence[np.ndarray]) -> list[tuple[str, float]]:
    import numpy as np

    activations = np.asarray(clip_activations, dtype=np.float32)
    _validate_effnet_activations(activations, len(clip_activations))
    scores = activations.mean(axis=0)
    predictions = {}
    for index in np.argsort(-scores, kind="stable"):
        score = scores[index]
        if score < np.float32(0.08):
            break
        if score < np.float32(0.15) and predictions:
            break
        _, _, style = EFFNET_CLASSES[index].partition("---")
        name = style.strip().lower()
        key = genre_key(name)
        if not key or key in predictions:
            continue
        predictions[key] = (name, float(score))
        if score < np.float32(0.15) or len(predictions) == MAX_AUDIO_GENRES:
            break
    return list(predictions.values())


def mean_pool(vectors: Sequence[np.ndarray], dimensions: int) -> np.ndarray:
    import numpy as np

    array = np.asarray(vectors, dtype=np.float32)
    if array.ndim != 2 or array.shape[1] != dimensions or not np.isfinite(array).all():
        raise ValueError(f"Expected finite {dimensions}-dimensional embeddings")
    pooled = array.mean(axis=0)
    norm = np.linalg.norm(pooled)
    if not np.isfinite(norm) or norm == 0:
        raise ValueError("Embedding has no finite direction")
    return pooled / norm


def _resample(audio: np.ndarray, rate: int) -> np.ndarray:
    from scipy.signal import resample_poly

    divisor = gcd(SAMPLE_RATE, rate)
    return resample_poly(audio, rate // divisor, SAMPLE_RATE // divisor)


def _effnet_weights(settings: Settings) -> Path:
    path = settings.model_cache_dir / EFFNET_FILE
    if path.is_file():
        return path
    path.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile(dir=path.parent, delete=False) as download:
        staged = Path(download.name)
        try:
            digest = sha256()
            with httpx.stream("GET", EFFNET_URL, timeout=60) as response:
                response.raise_for_status()
                for chunk in response.iter_bytes():
                    digest.update(chunk)
                    download.write(chunk)
            if digest.hexdigest() != EFFNET_SHA256:
                raise ValueError("Discogs-EffNet checkpoint checksum mismatch")
            download.close()
            staged.replace(path)
        finally:
            staged.unlink(missing_ok=True)
    return path


class EffNetEmbedder:
    name = "discogs-effnet"
    dimensions = 1280

    def __init__(self, settings: Settings):
        from essentia import standard as es
        from onnxruntime import InferenceSession, SessionOptions

        options = SessionOptions()
        options.intra_op_num_threads = settings.threads
        options.inter_op_num_threads = 1
        self.session = InferenceSession(
            str(_effnet_weights(settings)), sess_options=options, providers=["CPUExecutionProvider"],
        )
        self.frame_generator = es.FrameGenerator
        self.mel = es.TensorflowInputMusiCNN()

    def embed_audio(self, audio: np.ndarray) -> np.ndarray:
        return self.embed_audio_with_activations(audio)[0]

    def embed_audio_with_activations(self, audio: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        import numpy as np

        audio = _resample(audio, 16_000)
        # Essentia's EffNet uses 512-sample frames, a 256-sample hop,
        # and 128-frame patches with a 62-frame hop.
        mel = np.asarray([
            self.mel(frame) for frame in self.frame_generator(audio, frameSize=512, hopSize=256)
        ])
        if len(mel) < 128:
            mel = np.pad(mel, ((0, 128 - len(mel)), (0, 0)), mode="edge")
        patch_starts = range(0, len(mel) - 127, 62)
        activations = []
        embeddings = []
        for start in range(0, len(patch_starts), 8):
            batch = np.stack([mel[offset:offset + 128] for offset in patch_starts[start:start + 8]])
            scores, vectors = self.session.run(
                ["activations", "embeddings"], {"melspectrogram": batch},
            )
            _validate_effnet_activations(scores, len(batch))
            activations.append(scores)
            embeddings.append(vectors)
        return np.concatenate(embeddings).mean(axis=0), np.concatenate(activations).mean(axis=0)


class ClapEmbedder:
    name = "clap-htsat-unfused"
    dimensions = 512

    def __init__(self, settings: Settings, *, text_only: bool = False):
        import torch
        from transformers import ClapModel, ClapProcessor, ClapTextModelWithProjection

        checkpoint = {"cache_dir": settings.model_cache_dir, "revision": CLAP_REVISION}
        self.torch = torch
        self.text_only = text_only
        self.processor = ClapProcessor.from_pretrained(CLAP_ID, **checkpoint)
        loader = ClapTextModelWithProjection if text_only else ClapModel
        self.model = loader.from_pretrained(CLAP_ID, **checkpoint).eval()

    def embed_audio(self, audio: np.ndarray) -> np.ndarray:
        import numpy as np

        # Explicit windows cover the preview without the processor's random 10 s crop.
        window = 10 * SAMPLE_RATE
        vectors = []
        lengths = []
        with self.torch.inference_mode():
            for start in range(0, len(audio), window):
                samples = audio[start:start + window]
                inputs = self.processor(audio=samples, sampling_rate=SAMPLE_RATE, return_tensors="pt")
                vector = self.model.get_audio_features(**inputs)[0].cpu().numpy()
                vectors.append(vector)
                lengths.append(len(samples))
        return np.average(vectors, axis=0, weights=lengths)

    def embed_text(self, query: str) -> np.ndarray:
        inputs = self.processor(text=query, truncation=True, return_tensors="pt")
        with self.torch.inference_mode():
            if self.text_only:
                features = self.model(**inputs).text_embeds
            else:
                features = self.model.get_text_features(**inputs)
            return mean_pool([features[0].cpu().numpy()], self.dimensions)


def _configure_inference(settings: Settings) -> None:
    settings.configure_process()

    import torch

    torch.set_num_threads(settings.threads)
    torch.set_num_interop_threads(1)


def _run_album(connection: Connection, settings: Settings, pcm_clips: list[bytes]) -> None:
    with connection:
        try:
            _configure_inference(settings)

            import numpy as np

            clips = [np.frombuffer(pcm, dtype="<f4") for pcm in pcm_clips]
            vectors = []
            clip_vectors = []
            genres = []
            raw_effnet_embeddings: list[np.ndarray] = []
            for embedder in (EffNetEmbedder, ClapEmbedder):
                model = embedder(settings)
                connection.send(("loaded", (embedder.name,)))
                try:
                    if embedder is EffNetEmbedder:
                        embeddings, activations = zip(*(model.embed_audio_with_activations(clip) for clip in clips))
                        raw_effnet_embeddings = list(embeddings)
                        genres = predict_genres(activations)
                    else:
                        embeddings = [model.embed_audio(clip) for clip in clips]
                    vectors.append(mean_pool(embeddings, embedder.dimensions).tolist())
                    clip_vectors.append([
                        mean_pool([vector], embedder.dimensions).tolist() for vector in embeddings
                    ])
                finally:
                    del model
                    gc.collect()
                connection.send(("loaded", ()))
            from .audio_features import EffNetClassifierHeads, aggregate_album_features, extract_dsp_features

            heads = EffNetClassifierHeads(settings)
            track_features = []
            for clip, raw_vec in zip(clips, raw_effnet_embeddings):
                feat = extract_dsp_features(clip)
                feat.update(heads.predict(raw_vec))
                track_features.append(feat)
            album_features = aggregate_album_features(track_features)
            del heads
            gc.collect()
            effnet_tracks, clap_tracks = clip_vectors
            track_vectors = tuple(zip(effnet_tracks, clap_tracks, strict=True))
            connection.send(("result", AlbumEmbedding(
                tuple(vectors), genres, track_vectors, album_features, tuple(track_features),
            )))
        except Exception as exc:
            connection.send(("error", f"{type(exc).__name__}: {exc}"))


def _run_text(connection: Connection, settings: Settings) -> None:
    with connection:
        try:
            _configure_inference(settings)
            model = ClapEmbedder(settings, text_only=True)
            connection.send(("loaded", (ClapEmbedder.name,)))
            while True:
                try:
                    query = connection.recv()
                except EOFError:
                    return
                connection.send(("result", model.embed_text(query).tolist()))
        except Exception as exc:
            connection.send(("error", f"{type(exc).__name__}: {exc}"))


def _stop_worker(process: BaseProcess, connection: Connection) -> None:
    connection.close()
    if process.is_alive():
        process.terminate()
        process.join(timeout=1)
        if process.is_alive():
            process.kill()
    process.join()
    process.close()


class Models:
    """Serialize inference and keep only the text model warm between requests."""

    def __init__(self, settings: Settings):
        self.settings = settings
        self.loaded_models: tuple[str, ...] = ()
        self._lock = Lock()
        self._text_worker: tuple[BaseProcess, Connection] | None = None
        self._text_deadline = 0.0

    def _start_worker(self, target, *args) -> tuple[BaseProcess, Connection]:
        parent, child = SPAWN.Pipe()
        process = SPAWN.Process(target=target, args=(child, self.settings, *args), daemon=True)
        try:
            process.start()
        except BaseException:
            parent.close()
            raise
        finally:
            child.close()
        return process, parent

    def _receive(self, connection: Connection, timeout: float):
        deadline = monotonic() + timeout
        while True:
            try:
                if not connection.poll(max(0, deadline - monotonic())):
                    raise TimeoutError("Model worker timed out before returning an embedding")
                kind, value = connection.recv()
            except TimeoutError:
                raise
            except (EOFError, OSError) as exc:
                raise RuntimeError("Model worker exited before returning an embedding") from exc
            if kind == "loaded":
                self.loaded_models = value
            elif kind == "result":
                return value
            else:
                raise RuntimeError(value)

    def _unload_text(self) -> None:
        if self._text_worker is not None:
            _stop_worker(*self._text_worker)
            self._text_worker = None
            self.loaded_models = ()

    def unload_idle(self) -> None:
        if self._lock.acquire(blocking=False):
            try:
                if monotonic() >= self._text_deadline:
                    self._unload_text()
            finally:
                self._lock.release()

    def close(self) -> None:
        with self._lock:
            self._unload_text()

    def embed_album(self, clips: list[bytes]) -> tuple[list[float], ...]:
        return self.embed_album_with_genres(clips).vectors

    def embed_album_with_genres(self, clips: list[bytes]) -> AlbumEmbedding:
        with self._lock:
            self._unload_text()
            process, connection = self._start_worker(_run_album, clips)
            try:
                result = self._receive(connection, ALBUM_TIMEOUT_SECONDS)
                process.join(timeout=5)
                return result
            finally:
                _stop_worker(process, connection)
                self.loaded_models = ()

    def embed_text(self, query: str) -> list[float]:
        with self._lock:
            if self._text_worker is not None:
                process, _ = self._text_worker
                if monotonic() >= self._text_deadline or not process.is_alive():
                    self._unload_text()
            if self._text_worker is None:
                self._text_worker = self._start_worker(_run_text)
            _, connection = self._text_worker
            try:
                connection.send(query)
                result = self._receive(connection, TEXT_TIMEOUT_SECONDS)
            except BaseException:
                self._unload_text()
                raise
            self._text_deadline = monotonic() + self.settings.idle_unload_seconds
            return result
