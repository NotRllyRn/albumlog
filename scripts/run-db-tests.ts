import { spawn } from "node:child_process";

import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";

const suiteDatabases = [
  ["ALBUMLOG_TEST_DATABASE_URL", "albumlog_test_routes"],
  ["ALBUMLOG_TEST_CMS_DATABASE_URL", "albumlog_test_cms"],
  ["ALBUMLOG_TEST_CONTENT_DATABASE_URL", "albumlog_test_content"],
  ["ALBUMLOG_TEST_DUPLICATES_DATABASE_URL", "albumlog_test_duplicates"],
  ["ALBUMLOG_TEST_ARTWORK_DATABASE_URL", "albumlog_test_artwork"],
  ["ALBUMLOG_TEST_ENRICHMENT_DATABASE_URL", "albumlog_test_enrichment"],
  ["ALBUMLOG_TEST_LEGACY_DATABASE_URL", "albumlog_test_legacy"],
  ["ALBUMLOG_TEST_LIKED_TRACKS_DATABASE_URL", "albumlog_test_liked_tracks"],
  ["ALBUMLOG_TEST_LIKED_UNLOGGED_DATABASE_URL", "albumlog_test_liked_unlogged"],
  ["ALBUMLOG_TEST_LIKES_DATABASE_URL", "albumlog_test_likes"],
  ["ALBUMLOG_TEST_PUBLIC_DATABASE_URL", "albumlog_test_public"],
  ["ALBUMLOG_TEST_SIMILARITY_DATABASE_URL", "albumlog_test_similarity"],
  ["ALBUMLOG_TEST_TRACKER_DATABASE_URL", "albumlog_test_tracker"],
  ["ALBUMLOG_TEST_VINYL_DATABASE_URL", "albumlog_test_vinyl"],
] as const;

function withDatabase(baseUrl: string, dbName: string) {
  const url = new URL(baseUrl);
  url.pathname = `/${dbName}`;
  return url.href;
}

async function prepareDatabases(baseUrl: string) {
  const parsed = new URL(baseUrl);
  if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") {
    throw new Error(`Refusing to run destructive DB tests against non-local host: ${parsed.hostname}`);
  }

  const adminPool = new Pool({ connectionString: withDatabase(baseUrl, "postgres") });
  try {
    const existing = await adminPool.query<{ datname: string }>("SELECT datname FROM pg_database");
    const names = new Set(existing.rows.map((row) => row.datname));
    for (const [, dbName] of suiteDatabases) {
      if (!names.has(dbName)) {
        await adminPool.query(`CREATE DATABASE "${dbName}"`);
      }
    }
  } finally {
    await adminPool.end();
  }

  await Promise.all(suiteDatabases.map(async ([, dbName]) => {
    const pool = new Pool({ connectionString: withDatabase(baseUrl, dbName) });
    try {
      await pool.query("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
      await pool.query("DROP SCHEMA IF EXISTS drizzle CASCADE;");
      await migrate(drizzle(pool), { migrationsFolder: "./drizzle" });
    } finally {
      await pool.end();
    }
  }));
}

async function main() {
  const baseUrl = process.env.ALBUMLOG_TEST_BASE_URL ?? "postgresql://albumlog:albumlog@127.0.0.1:5435/albumlog";
  await prepareDatabases(baseUrl);

  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const [envVar, dbName] of suiteDatabases) {
    env[envVar] ??= withDatabase(baseUrl, dbName);
  }

  const exitCode = await new Promise<number>((resolve, reject) => {
    const child = spawn("pnpm", ["exec", "vitest", "run", ...process.argv.slice(2)], {
      stdio: "inherit",
      env,
    });
    child.on("error", reject);
    child.on("exit", (code) => resolve(code ?? 1));
  });
  process.exitCode = exitCode;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
