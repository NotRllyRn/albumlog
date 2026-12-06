import { z } from "zod";

import { getDatabase } from "@/db";
import { searchByClapVibe } from "@/lib/similarity";

const query = z.object({
  q: z.string().trim().min(1).max(4096).refine((value) => !value.includes("\0")),
  limit: z.coerce.number().int().min(1).max(100).default(10),
});

export async function GET(request: Request) {
  const options = query.safeParse(Object.fromEntries(new URL(request.url).searchParams));
  if (!options.success) {
    return Response.json({ error: "Invalid query or limit." }, { status: 400 });
  }

  const { q, limit } = options.data;
  return Response.json(await searchByClapVibe(getDatabase().db, q, { limit }));
}
