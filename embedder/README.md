# Audio embedder

The optional sidecar reads `embed_audio` jobs from PostgreSQL. It samples up to five tracks from iTunes and Deezer previews, then computes Discogs-EffNet, CLAP and MERT album vectors one model at a time. Preview files are deleted after decoding. Model checkpoints are cached on disk.

## Run

Start PostgreSQL and apply the app's migrations first. From the repo root, supply the database URL as seen from the Compose network. The example uses the development defaults.

```sh
export DATABASE_URL=postgresql://albumlog:albumlog@postgres:5432/albumlog
docker compose --profile embedder build embedder
docker compose --profile embedder run --rm -e DATABASE_URL \
  -v albumlog-models:/cache/models embedder --once
```

`--once` drains due jobs and exits. Schedule it to pick up future jobs and retries, or start the daemon for continuous processing and CLAP text search.

```sh
docker compose --profile embedder run -d --rm --name albumlog-embedder --use-aliases \
  -e DATABASE_URL -v albumlog-models:/cache/models embedder
```

Use `EMBEDDER_URL=http://embedder:8100` from the web container. On the internal Compose network, `GET /health` reports loaded models and thread count, `POST /jobs/wake` prompts an immediate poll, and `POST /embed/text` accepts `{"query":"warm, dusty soul"}` and returns a 512-dimensional vector. The text model unloads after five idle minutes or before an album starts. Keep the sidecar on the internal network.

| Environment variable | Default |
| --- | --- |
| `DATABASE_URL` | Required |
| `OMP_NUM_THREADS` | `2` (maximum 2) |
| `IDLE_UNLOAD_SECONDS` | `300` |
| `POLL_INTERVAL_SECONDS` | `10` |
| `MAX_PREVIEW_TRACKS` | `5` (maximum 5) |
| `EMBEDDER_PORT` | `8100` |
| `NICENESS` | `10` |
| `MODEL_CACHE_DIR` | `/cache/models` |

The image uses the Linux x86-64 Essentia wheel. First inference downloads the model weights. Discogs-EffNet and MERT have noncommercial weight licenses.

## Backfill

Run this in PostgreSQL to queue albums with missing audio vectors. Then run the sidecar. Failed attempts retry after 30 and 60 seconds before reaching `failed` on attempt three. If previews are unavailable, the job records the error and leaves the existing vectors in place.

```sql
INSERT INTO jobs (type, payload)
SELECT 'embed_audio', jsonb_build_object('albumId', a.id)
FROM albums a
WHERE (a.effnet_vec IS NULL OR a.clap_vec IS NULL OR a.mert_vec IS NULL)
  AND NOT EXISTS (
    SELECT 1 FROM jobs j
    WHERE j.type = 'embed_audio' AND j.status IN ('pending', 'running')
      AND j.payload->>'albumId' = a.id::text
  );
```

## Tests

From the repo root, run the unit tests with Python 3.12 or 3.13. They mock downloads, models and PostgreSQL.

```sh
python3 -m venv /tmp/albumlog-embedder-tests
. /tmp/albumlog-embedder-tests/bin/activate
python -m pip install pytest numpy httpx 'psycopg[binary]' fastapi
python -m pytest embedder/tests
```

For a host runtime, use Python 3.12 with `ffmpeg` and `libsndfile1`. Install `torch==2.9.1+cpu` from `https://download.pytorch.org/whl/cpu` before installing `embedder/requirements.txt`. Set a writable `MODEL_CACHE_DIR` and run `python -m embedder.app.worker --once`.
