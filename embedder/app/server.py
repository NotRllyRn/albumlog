import asyncio
from contextlib import asynccontextmanager, suppress
from subprocess import SubprocessError
from threading import Thread
from typing import TYPE_CHECKING, Annotated

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field, StringConstraints

from .previews import inspect_youtube, search_youtube

if TYPE_CHECKING:
    from .config import Settings
    from .models import Models
    from .worker import Worker


class TextRequest(BaseModel):
    query: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=4096)]


class YouTubeSearchRequest(BaseModel):
    query: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200, pattern=r"^[^\x00]+$")]
    limit: Annotated[int, Field(strict=True)] = 6


class YouTubeInspectRequest(BaseModel):
    url: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=2048, pattern=r"^[^\x00]+$")]


def create_app(settings: "Settings", models: "Models", worker: "Worker") -> FastAPI:
    text_slot = asyncio.Semaphore(1)
    search_slot = asyncio.Semaphore(1)

    def release_text_slot(inference: asyncio.Future) -> None:
        text_slot.release()
        if not inference.cancelled():
            inference.exception()

    async def unload_idle() -> None:
        while True:
            await asyncio.sleep(1)
            await asyncio.to_thread(models.unload_idle)

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        thread = Thread(target=worker.run, name="audio-worker")
        thread.start()
        idle_task = asyncio.create_task(unload_idle())
        try:
            yield
        finally:
            worker.stop()
            idle_task.cancel()
            with suppress(asyncio.CancelledError):
                await idle_task
            await asyncio.to_thread(thread.join)
            await asyncio.to_thread(models.close)

    app = FastAPI(lifespan=lifespan)

    @app.get("/health")
    async def health():
        return {"status": "ok", "loaded_models": list(models.loaded_models), "threads": settings.threads}

    @app.post("/embed/text")
    async def embed_text(request: TextRequest):
        if text_slot.locked():
            raise HTTPException(status_code=503, detail="Text embedding is busy")
        await text_slot.acquire()
        try:
            inference = asyncio.get_running_loop().run_in_executor(None, models.embed_text, request.query)
        except BaseException:
            text_slot.release()
            raise
        # A canceled request must hold its slot until the synchronous inference finishes.
        inference.add_done_callback(release_text_slot)
        return {"vector": await asyncio.shield(inference)}

    @app.post("/jobs/wake")
    async def wake():
        worker.wake()
        return {"status": "ok"}

    @app.post("/search-youtube")
    async def youtube_search(request: YouTubeSearchRequest):
        if search_slot.locked():
            raise HTTPException(status_code=503, detail="YouTube search is busy. Try again.")
        async with search_slot:
            try:
                return {"results": await search_youtube(request.query, min(8, max(1, request.limit)))}
            except TimeoutError as exc:
                raise HTTPException(status_code=504, detail="YouTube search timed out. Try again.") from exc
            except (OSError, SubprocessError, ValueError) as exc:
                raise HTTPException(status_code=502, detail="YouTube search failed. Try again.") from exc

    @app.post("/inspect-youtube")
    async def youtube_inspect(request: YouTubeInspectRequest):
        if search_slot.locked():
            raise HTTPException(status_code=503, detail="YouTube inspect is busy. Try again.")
        async with search_slot:
            try:
                return await inspect_youtube(request.url)
            except TimeoutError as exc:
                raise HTTPException(status_code=504, detail="YouTube inspect timed out. Try again.") from exc
            except (OSError, SubprocessError, ValueError) as exc:
                raise HTTPException(status_code=502, detail="Could not inspect YouTube URL.") from exc

    return app
