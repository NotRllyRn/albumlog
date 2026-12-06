import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GET } from "./route";

const { query } = vi.hoisted(() => ({ query: vi.fn() }));

vi.mock("@/db", () => ({
  getDatabase: () => ({ pool: { query } }),
}));

describe("GET /api/health", () => {
  const timestamp = "2026-12-06T00:00:00.000Z";

  beforeEach(() => {
    query.mockReset();
    vi.useFakeTimers();
    vi.setSystemTime(new Date(timestamp));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("probes PostgreSQL when DATABASE_URL is set", async () => {
    vi.stubEnv("DATABASE_URL", "postgresql://localhost/albumlog");
    query.mockResolvedValueOnce({ rows: [{ "?column?": 1 }] });

    const response = await GET();

    expect(query).toHaveBeenCalledOnce();
    expect(query).toHaveBeenCalledWith({ text: "SELECT 1", query_timeout: 2_000 });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok", db: "connected", timestamp });
  });

  it("returns 503 with error status when the configured database fails", async () => {
    vi.stubEnv("DATABASE_URL", "postgresql://localhost/albumlog");
    query.mockRejectedValueOnce(new Error("Connection refused"));

    const response = await GET();

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ status: "error", db: "error", timestamp });
  });

  it("returns 503 with error status when DATABASE_URL is unset", async () => {
    vi.stubEnv("DATABASE_URL", undefined);

    const response = await GET();

    expect(query).not.toHaveBeenCalled();
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ status: "error", db: "error", timestamp });
  });
});
