import { getTableName } from "drizzle-orm";
import { getTableConfig, type PgTable } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";

import * as schema from "./schema";

const tables = [
  [schema.albums, "albums"],
  [schema.tracks, "tracks"],
  [schema.artists, "artists"],
  [schema.genres, "genres"],
  [schema.albumArtists, "album_artists"],
  [schema.albumGenres, "album_genres"],
  [schema.listenEvents, "listen_events"],
  [schema.playbackState, "playback_state"],
  [schema.appSettings, "app_settings"],
  [schema.inProgressTracks, "in_progress_tracks"],
  [schema.lists, "lists"],
  [schema.listItems, "list_items"],
  [schema.posts, "posts"],
  [schema.likes, "likes"],
  [schema.externalDiscoveryCache, "external_discovery_cache"],
  [schema.jobs, "jobs"],
  [schema.adminSessions, "admin_sessions"],
] satisfies [PgTable, string][];

describe("database schema", () => {
  it("exports the initial tables", () => {
    for (const [table, name] of tables) {
      expect(getTableName(table)).toBe(name);
    }
  });

  it("defines lifecycle states and defaults new albums to the queue", () => {
    expect(schema.albumStatus.enumValues).toEqual([
      "listen_to",
      "in_progress",
      "pending_review",
      "reviewed",
    ]);
    expect(schema.albums.status.default).toBe("listen_to");
    expect(schema.releaseType.enumValues).toEqual([
      "album",
      "ep",
      "single",
      "compilation",
      "live",
      "other",
    ]);
    expect(schema.listenSource.enumValues).toEqual(["spotify", "manual", "wordpress_import", "vinyl"]);
    expect(schema.jobStatus.enumValues).toEqual(["pending", "running", "completed", "failed"]);
    expect(schema.jobs.status.default).toBe("pending");
  });

  it("defaults album and artist locks to empty JSON objects", () => {
    for (const column of [schema.albums.lockedFields, schema.artists.lockedFields]) {
      expect(column.name).toBe("locked_fields");
      expect(column.getSQLType()).toBe("jsonb");
      expect(column.notNull).toBe(true);
      expect(column.default).toEqual({});
    }
  });

  it("keeps the four embedding dimensions distinct and nullable", () => {
    const { metadataVec, effnetVec, clapVec, mertVec } = schema.albums;
    const columns = [metadataVec, effnetVec, clapVec, mertVec];

    expect(columns.map((column) => column.getSQLType())).toEqual([
      "vector(384)",
      "vector(1280)",
      "vector(512)",
      "vector(768)",
    ]);
    expect(columns.every((column) => !column.notNull)).toBe(true);
  });

  it("enforces one like per visitor and cascades from album or post", () => {
    const config = getTableConfig(schema.likes);

    expect(config.foreignKeys).toHaveLength(2);
    expect(config.checks.map((c) => c.name)).toContain("likes_exactly_one_target");
    expect(config.indexes).toHaveLength(2);
    for (const index of config.indexes) {
      expect(index.config.unique).toBe(true);
    }
    expect(config.indexes.map((i) => i.config.name).sort()).toEqual([
      "likes_album_visitor_idx",
      "likes_post_visitor_idx",
    ]);
  });
});
