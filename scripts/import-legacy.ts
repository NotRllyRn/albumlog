import { parseArgs } from "node:util";

import { getDatabase } from "@/db";
import { LegacyImportError, runLegacyImport } from "@/lib/legacy-import";

async function main() {
  let args;
  try {
    args = parseArgs({
      options: {
        "dry-run": { type: "boolean" },
        limit: { type: "string" },
        sqlite: { type: "string" },
        "spotify-tokens": { type: "string" },
        "skip-media": { type: "boolean" },
        "enqueue-embed": { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    }).values;
  } catch {
    throw new LegacyImportError("Invalid arguments. Run with --help for usage.");
  }
  if (args.help) {
    console.log(`Usage: npx tsx scripts/import-legacy.ts [--dry-run] [--limit N] [--sqlite path]
       [--spotify-tokens path] [--skip-media] [--enqueue-embed]

Set WORDPRESS_URL (or WORDPRESS_BASE_URL), and optionally WORDPRESS_USERNAME
and WORDPRESS_APP_PASSWORD. A live import requires DATABASE_URL.
--dry-run shows source counts without PostgreSQL or media writes.
--limit applies separately to WordPress posts and unposted SQLite albums.`);
    return;
  }

  if (args.limit !== undefined && !/^[1-9]\d*$/.test(args.limit)) {
    throw new LegacyImportError("--limit must be a positive integer.");
  }
  const url = process.env.WORDPRESS_URL || process.env.WORDPRESS_BASE_URL;
  if (!url) throw new LegacyImportError("WORDPRESS_URL is required.");
  if (!args["dry-run"] && !process.env.DATABASE_URL) throw new LegacyImportError("DATABASE_URL is required for an import.");
  const database = args["dry-run"] ? undefined : getDatabase();
  try {
    const summary = await runLegacyImport({
      db: database?.db,
      wordpress: {
        url,
        username: process.env.WORDPRESS_USERNAME,
        appPassword: process.env.WORDPRESS_APP_PASSWORD,
      },
      dryRun: args["dry-run"],
      limit: args.limit === undefined ? undefined : Number(args.limit),
      sqlitePath: args.sqlite,
      spotifyTokensPath: args["spotify-tokens"],
      skipMedia: args["skip-media"],
      enqueueEmbed: args["enqueue-embed"],
      warn: (message) => console.warn(message),
    });
    if (args["dry-run"]) console.log("Dry run (source counts)");
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    await database?.pool.end();
  }
}

main().catch((error: unknown) => {
  // Drizzle query errors can contain parameters, including Spotify tokens.
  console.error(error instanceof LegacyImportError ? error.message : "Legacy import failed during database or graph work.");
  process.exitCode = 1;
});
