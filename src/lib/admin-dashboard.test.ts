import { describe, expect, it } from "vitest";

import { parseBackfillStatuses } from "./admin-dashboard";

describe("parseBackfillStatuses", () => {
  const now = Date.parse("2026-12-11T01:15:00Z");

  it("marks recent running backfills active and stale ones inactive", () => {
    const rows = [
      {
        key: "backfill:previews",
        value: {
          name: "previews",
          status: "running",
          processed: 920,
          total: 1545,
          detail: "9200 previews saved",
          updatedAt: "2026-12-11T01:14:30Z",
        },
        updatedAt: new Date("2026-12-11T01:14:30Z"),
      },
      {
        key: "backfill:audio_features",
        value: {
          name: "audio_features",
          status: "running",
          processed: 100,
          total: 2719,
          detail: "420 tracks analyzed",
          updatedAt: "2026-12-11T01:05:00Z",
        },
        updatedAt: new Date("2026-12-11T01:05:00Z"),
      },
      {
        key: "backfill:track_embeddings",
        value: {
          name: "track_embeddings",
          status: "completed",
          processed: 50,
          total: 50,
          detail: "400 tracks embedded",
          updatedAt: "2026-12-11T01:14:55Z",
        },
        updatedAt: new Date("2026-12-11T01:14:55Z"),
      },
      {
        key: "spotify_polling_enabled",
        value: true,
        updatedAt: new Date(now),
      },
    ];

    const parsed = parseBackfillStatuses(rows, now);
    expect(parsed).toHaveLength(3);
    expect(parsed[0]).toMatchObject({
      name: "previews",
      label: "Track previews",
      status: "running",
      processed: 920,
      total: 1545,
      active: true,
    });
    expect(parsed[1]).toMatchObject({
      name: "audio_features",
      label: "Audio features",
      status: "running",
      active: false,
    });
    expect(parsed[2]).toMatchObject({
      name: "track_embeddings",
      label: "Track embeddings",
      status: "completed",
      active: false,
    });
  });
});
