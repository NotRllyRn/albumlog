from __future__ import annotations

import logging
from collections import Counter
from math import gcd, isfinite
from pathlib import Path
from statistics import median
from tempfile import NamedTemporaryFile
from typing import TYPE_CHECKING

import httpx

from .config import Settings
from .previews import SAMPLE_RATE

if TYPE_CHECKING:
    import numpy as np

log = logging.getLogger(__name__)

HEADS_BASE_URL = "https://essentia.upf.edu/models/classification-heads"

# Verified class indices from each model's Essentia metadata JSON:
# (head_name, positive_class_index, output_key)
EFFNET_HEADS: tuple[tuple[str, int, str], ...] = (
    ("voice_instrumental", 0, "instrumental"),  # ['instrumental', 'voice']
    ("danceability", 0, "danceability"),        # ['danceable', 'not_danceable']
    ("mood_acoustic", 0, "acoustic"),           # ['acoustic', 'non_acoustic']
    ("mood_aggressive", 0, "aggressive"),       # ['aggressive', 'not_aggressive']
    ("mood_electronic", 0, "electronic"),       # ['electronic', 'non_electronic']
    ("mood_happy", 0, "happy"),                 # ['happy', 'non_happy']
    ("mood_party", 1, "party"),                 # ['non_party', 'party']
    ("mood_relaxed", 1, "relaxed"),             # ['non_relaxed', 'relaxed']
    ("mood_sad", 1, "sad"),                     # ['non_sad', 'sad']
)


def _resample_44k(audio: np.ndarray) -> np.ndarray:
    import numpy as np
    from scipy.signal import resample_poly

    divisor = gcd(SAMPLE_RATE, 44_100)
    return resample_poly(audio, 44_100 // divisor, SAMPLE_RATE // divisor).astype(np.float32, copy=False)


def extract_dsp_features(audio_48k: np.ndarray) -> dict:
    """Compute BPM, musical key/scale, loudness (dB), and dynamic complexity via Essentia."""
    from essentia import standard as es

    audio = _resample_44k(audio_48k)
    bpm_val: float | None = None
    musical_key: str | None = None
    key_strength: float | None = None
    loudness_db: float | None = None
    dynamic_complexity: float | None = None

    try:
        bpm, _, _, _, _ = es.RhythmExtractor2013(method="degara")(audio)
        if isfinite(bpm) and 20.0 <= float(bpm) <= 300.0:
            bpm_val = round(float(bpm), 1)
    except Exception:
        pass

    try:
        key, scale, strength = es.KeyExtractor()(audio)
        if isinstance(key, str) and key and isinstance(scale, str) and scale:
            musical_key = f"{key} {scale}"
        if isfinite(strength):
            key_strength = round(float(strength), 3)
    except Exception:
        pass

    try:
        dc, loud = es.DynamicComplexity()(audio)
        if isfinite(loud):
            loudness_db = round(float(loud), 2)
        if isfinite(dc):
            dynamic_complexity = round(float(dc), 2)
    except Exception:
        pass

    return {
        "bpm": bpm_val,
        "musicalKey": musical_key,
        "keyStrength": key_strength,
        "loudnessDb": loudness_db,
        "dynamicComplexity": dynamic_complexity,
    }


def _head_path(settings: Settings, head_name: str) -> Path:
    directory = settings.model_cache_dir / "heads"
    filename = f"{head_name}-discogs-effnet-1.onnx"
    path = directory / filename
    if path.is_file():
        return path
    directory.mkdir(parents=True, exist_ok=True)
    url = f"{HEADS_BASE_URL}/{head_name}/{filename}"
    with NamedTemporaryFile(dir=directory, delete=False) as download:
        staged = Path(download.name)
        try:
            with httpx.stream("GET", url, timeout=30) as response:
                response.raise_for_status()
                for chunk in response.iter_bytes():
                    download.write(chunk)
            download.close()
            staged.replace(path)
        finally:
            staged.unlink(missing_ok=True)
    return path


class EffNetClassifierHeads:
    """Runs Essentia's tiny 1-layer ONNX classifier heads on 1280-d Discogs-EffNet embeddings."""

    def __init__(self, settings: Settings):
        from onnxruntime import InferenceSession, SessionOptions

        self._sessions: list[tuple[str, int, str, InferenceSession]] = []
        options = SessionOptions()
        options.intra_op_num_threads = settings.threads
        options.inter_op_num_threads = 1
        for head_name, pos_idx, out_key in EFFNET_HEADS:
            try:
                path = _head_path(settings, head_name)
                sess = InferenceSession(str(path), sess_options=options, providers=["CPUExecutionProvider"])
                self._sessions.append((head_name, pos_idx, out_key, sess))
            except Exception as exc:
                log.warning("Could not load Essentia head %s: %s", head_name, exc)

    def predict(self, effnet_embedding: np.ndarray) -> dict:
        import numpy as np

        vec = np.asarray(effnet_embedding, dtype=np.float32)
        if vec.ndim == 1:
            vec = vec.reshape(1, -1)
        if vec.shape[1] != 1280 or not np.isfinite(vec).all():
            return {}
        scores: dict[str, float] = {}
        moods: dict[str, float] = {}
        for head_name, pos_idx, out_key, sess in self._sessions:
            try:
                out = sess.run(None, {"embeddings": vec})[0]
                prob = float(np.mean(out[:, pos_idx]))
                if not isfinite(prob):
                    continue
                prob = round(max(0.0, min(1.0, prob)), 4)
                if head_name.startswith("mood_"):
                    moods[out_key] = prob
                else:
                    scores[out_key] = prob
            except Exception:
                continue
        result: dict = {}
        if "instrumental" in scores:
            result["instrumental"] = scores["instrumental"]
            result["voice"] = round(1.0 - scores["instrumental"], 4)
        if "danceability" in scores:
            result["danceability"] = scores["danceability"]
        if moods:
            result["moods"] = moods
        return result


def aggregate_album_features(track_features: list[dict]) -> dict | None:
    """Aggregate per-track DSP + classifier features into a compact album-level summary."""
    if not track_features:
        return None
    bpms = [f["bpm"] for f in track_features if isinstance(f.get("bpm"), (int, float))]
    keys = [f["musicalKey"] for f in track_features if isinstance(f.get("musicalKey"), str) and f["musicalKey"]]
    louds = [f["loudnessDb"] for f in track_features if isinstance(f.get("loudnessDb"), (int, float))]
    dcs = [f["dynamicComplexity"] for f in track_features if isinstance(f.get("dynamicComplexity"), (int, float))]

    out: dict = {}
    if bpms:
        out["bpm"] = round(float(median(bpms)), 1)
    if keys:
        out["musicalKey"] = Counter(keys).most_common(1)[0][0]
    if louds:
        out["loudnessDb"] = round(sum(louds) / len(louds), 2)
    if dcs:
        out["dynamicComplexity"] = round(sum(dcs) / len(dcs), 2)

    for scalar in ("instrumental", "voice", "danceability"):
        vals = [f[scalar] for f in track_features if isinstance(f.get(scalar), (int, float))]
        if vals:
            out[scalar] = round(sum(vals) / len(vals), 4)

    mood_buckets: dict[str, list[float]] = {}
    for f in track_features:
        moods = f.get("moods")
        if isinstance(moods, dict):
            for k, v in moods.items():
                if isinstance(v, (int, float)):
                    mood_buckets.setdefault(k, []).append(float(v))
    if mood_buckets:
        out["moods"] = {k: round(sum(vs) / len(vs), 4) for k, vs in sorted(mood_buckets.items())}

    return out or None
