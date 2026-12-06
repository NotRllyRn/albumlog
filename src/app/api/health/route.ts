import { getDatabase } from "@/db";

export const dynamic = "force-dynamic";

const healthQuery = { text: "SELECT 1", query_timeout: 2_000 };

export async function GET() {
  const timestamp = new Date().toISOString();

  if (!process.env.DATABASE_URL) {
    return Response.json(
      { status: "error" as const, db: "error" as const, timestamp },
      { status: 503 },
    );
  }

  try {
    await getDatabase().pool.query(healthQuery);
    return Response.json({ status: "ok" as const, db: "connected" as const, timestamp });
  } catch {
    return Response.json(
      { status: "error" as const, db: "error" as const, timestamp },
      { status: 503 },
    );
  }
}
