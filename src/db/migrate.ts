import nextEnv from "@next/env";
import { migrate } from "drizzle-orm/node-postgres/migrator";

import { getDatabase } from "./index";

async function main() {
  if (!process.env.DATABASE_URL) {
    nextEnv.loadEnvConfig(process.cwd(), process.env.NODE_ENV !== "production");
  }

  const { db, pool } = getDatabase();
  try {
    await migrate(db, { migrationsFolder: "./drizzle" });
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error("Database migration failed", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
