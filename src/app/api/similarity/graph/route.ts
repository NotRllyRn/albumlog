import { z } from "zod";

import { getDatabase } from "@/db";
import { getAlbumGraphJson, similarityModes } from "@/lib/similarity";

const query = z.object({
  mode: z.enum(similarityModes).default("hybrid"),
  k: z.coerce.number().int().min(1).max(20).default(3),
  minSimilarity: z.string().trim().min(1).pipe(z.coerce.number<string>().min(-1).max(1)).default(0.2),
});

export async function GET(request: Request) {
  const options = query.safeParse(Object.fromEntries(new URL(request.url).searchParams));
  if (!options.success) {
    return Response.json({ error: "Invalid mode, k, or minimum similarity." }, { status: 400 });
  }

  return new Response(await getAlbumGraphJson(getDatabase().db, options.data), {
    headers: { "Content-Type": "application/json" },
  });
}
