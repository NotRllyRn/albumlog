import asyncio
from threading import Event
from unittest.mock import Mock

import httpx
import pytest

from embedder.app.config import Settings
from embedder.app.server import create_app


def test_health_text_and_wake():
    worker = Mock()
    models = Mock(loaded_models=())
    models.embed_text.return_value = [0.0] * 511 + [1.0]
    app = create_app(Settings("unused"), models, worker)

    async def request_endpoints():
        transport = httpx.ASGITransport(app=app)
        async with app.router.lifespan_context(app):
            async with httpx.AsyncClient(transport=transport, base_url="http://embedder") as client:
                response = await client.get("/health")
                assert response.json() == {"status": "ok", "loaded_models": [], "threads": 2}
                response = await client.post("/embed/text", json={"query": "  warm soul  "})
                assert response.status_code == 200
                assert response.json() == {"vector": models.embed_text.return_value}
                models.embed_text.assert_called_once_with("warm soul")

                models.loaded_models = ("larger_clap_music",)
                response = await client.get("/health")
                assert response.json()["loaded_models"] == ["larger_clap_music"]

                response = await client.post("/embed/text", json={"query": "  "})
                assert response.status_code == 422
                response = await client.post("/embed/text", json={})
                assert response.status_code == 422
                response = await client.post("/jobs/wake")
                assert response.json() == {"status": "ok"}

    asyncio.run(request_endpoints())
    worker.run.assert_called_once()
    worker.wake.assert_called_once()
    worker.stop.assert_called_once()
    models.close.assert_called_once()


def test_text_overload_keeps_health_and_wake_responsive():
    async def request_endpoints():
        worker = Mock()
        models = Mock(loaded_models=())
        app = create_app(Settings("unused"), models, worker)
        loop = asyncio.get_running_loop()
        started = asyncio.Event()
        release = Event()

        def embed_text(query):
            loop.call_soon_threadsafe(started.set)
            assert release.wait(5)
            return [1.0]

        models.embed_text.side_effect = embed_text
        transport = httpx.ASGITransport(app=app)
        async with app.router.lifespan_context(app):
            async with httpx.AsyncClient(transport=transport, base_url="http://embedder") as client:
                active = asyncio.create_task(client.post("/embed/text", json={"query": "active"}))
                try:
                    await asyncio.wait_for(started.wait(), timeout=1)
                    overloaded = [client.post("/embed/text", json={"query": "overload"}) for _ in range(39)]
                    health, wake, *responses = await asyncio.wait_for(
                        asyncio.gather(client.get("/health"), client.post("/jobs/wake"), *overloaded),
                        timeout=1,
                    )
                    assert health.status_code == wake.status_code == 200
                    worker.wake.assert_called_once()
                    assert all(response.status_code == 503 for response in responses)
                    assert not active.done()
                    models.embed_text.assert_called_once_with("active")
                finally:
                    release.set()
                    response = await active
                assert response.status_code == 200
                retry = await client.post("/embed/text", json={"query": "retry"})
                assert retry.status_code == 200

    asyncio.run(request_endpoints())


def test_canceled_text_request_holds_slot_until_inference_finishes():
    async def request_endpoints():
        worker = Mock()
        models = Mock(loaded_models=())
        app = create_app(Settings("unused"), models, worker)
        loop = asyncio.get_running_loop()
        started = asyncio.Event()
        release = Event()

        def embed_text(query):
            loop.call_soon_threadsafe(started.set)
            assert release.wait(5)
            return [1.0]

        models.embed_text.side_effect = embed_text
        transport = httpx.ASGITransport(app=app)
        async with app.router.lifespan_context(app):
            async with httpx.AsyncClient(transport=transport, base_url="http://embedder") as client:
                active = asyncio.create_task(client.post("/embed/text", json={"query": "active"}))
                try:
                    await asyncio.wait_for(started.wait(), timeout=1)
                    active.cancel()
                    with pytest.raises(asyncio.CancelledError):
                        await active
                    response = await client.post("/embed/text", json={"query": "overload"})
                    assert response.status_code == 503
                    models.embed_text.assert_called_once_with("active")
                finally:
                    release.set()

    asyncio.run(request_endpoints())
