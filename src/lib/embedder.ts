export function embedderUrl() {
  return process.env.EMBEDDER_URL?.trim().replace(/\/+$/, "");
}

export function wakeEmbedder() {
  const url = embedderUrl();
  if (url) {
    void fetch(`${url}/jobs/wake`, {
      method: "POST",
      signal: AbortSignal.timeout(2_000),
    }).catch(() => {});
  }
}
