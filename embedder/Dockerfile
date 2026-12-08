FROM python:3.12-slim-bookworm
ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    OMP_NUM_THREADS=2 \
    MKL_NUM_THREADS=2 \
    MODEL_CACHE_DIR=/cache/models
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg libsndfile1 \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 10001 embedder \
    && useradd --uid 10001 --gid embedder --no-create-home --home-dir /cache embedder \
    && install -d -o embedder -g embedder /cache /cache/models /data/previews
WORKDIR /app
COPY requirements.txt ./
RUN pip install --no-cache-dir --index-url https://download.pytorch.org/whl/cpu 'torch==2.9.1+cpu' \
    && pip install --no-cache-dir -r requirements.txt
COPY app/ ./app/
USER embedder
EXPOSE 8100
ENTRYPOINT ["python", "-m", "app.worker"]
