import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

import * as schema from "./schema";

function createDatabase(connectionString: string) {
  const pool = new Pool({ connectionString, connectionTimeoutMillis: 2_000 });

  pool.on("error", (error) => {
    console.error("Idle PostgreSQL connection failed", error.name);
  });

  return { db: drizzle(pool, { schema }), pool };
}

const databaseGlobal = globalThis as typeof globalThis & {
  albumlogDatabase?: ReturnType<typeof createDatabase>;
};

export function getDatabase() {
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error("DATABASE_URL is required to connect to PostgreSQL");
  }

  return (databaseGlobal.albumlogDatabase ??= createDatabase(url));
}
