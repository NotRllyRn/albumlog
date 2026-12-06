import os
from dataclasses import dataclass
from pathlib import Path


def _integer(name: str, default: int, maximum: int | None = None) -> int:
    constraint = f"between 1 and {maximum}" if maximum is not None else "greater than zero"
    try:
        value = int(os.getenv(name, str(default)))
    except ValueError as exc:
        raise ValueError(f"{name} must be an integer {constraint}") from exc
    if value < 1 or (maximum is not None and value > maximum):
        raise ValueError(f"{name} must be an integer {constraint}")
    return value


@dataclass(frozen=True)
class Settings:
    database_url: str
    threads: int = 2
    idle_unload_seconds: int = 300
    poll_interval_seconds: int = 10
    max_preview_tracks: int = 5
    port: int = 8100
    niceness: int = 10
    model_cache_dir: Path = Path("/cache/models")

    @classmethod
    def from_env(cls) -> "Settings":
        database_url = os.getenv("DATABASE_URL")
        if not database_url:
            raise ValueError("DATABASE_URL is required")
        return cls(
            database_url=database_url,
            threads=_integer("OMP_NUM_THREADS", 2, 2),
            idle_unload_seconds=_integer("IDLE_UNLOAD_SECONDS", 300),
            poll_interval_seconds=_integer("POLL_INTERVAL_SECONDS", 10),
            max_preview_tracks=_integer("MAX_PREVIEW_TRACKS", 5, 5),
            port=_integer("EMBEDDER_PORT", 8100, 65535),
            niceness=_integer("NICENESS", 10, 19),
            model_cache_dir=Path(os.getenv("MODEL_CACHE_DIR", "/cache/models")),
        )

    def configure_process(self) -> None:
        for name in ("OMP_NUM_THREADS", "MKL_NUM_THREADS", "OPENBLAS_NUM_THREADS"):
            os.environ[name] = str(self.threads)
        os.environ["TOKENIZERS_PARALLELISM"] = "false"
        os.environ["HF_HOME"] = str(self.model_cache_dir / "huggingface")
        os.nice(max(0, self.niceness - os.nice(0)))
