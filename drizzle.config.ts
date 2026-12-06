import nextEnv from "@next/env";
import { defineConfig } from "drizzle-kit";

if (!process.env.DATABASE_URL) {
  nextEnv.loadEnvConfig(process.cwd(), true);
}

export default defineConfig({
  schema: "./src/db/schema.ts",
  out: "./drizzle",
  dialect: "postgresql",
  dbCredentials: { url: process.env.DATABASE_URL ?? "" },
  strict: true,
});
