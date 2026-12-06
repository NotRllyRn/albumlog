import { z } from "zod";

import { getDatabase } from "@/db";
import { getSimilarAlbums, similarityModes } from "@/lib/similarity";

const id = z.guid();
const query = z.object({
  mode: z.enum(similarityModes).default("hybrid"),
  limit: z.coerce.number().int().min(1).max(100).default(10),
});

export async function GET(request: Request, { params }: { params: Promise<{ albumId: string }> }) {
  const { albumId } = await params;
  if (!id.safeParse(albumId).success) {
    return Response.json({ error: "Invalid album ID." }, { status: 400 });
  }

  const options = query.safeParse(Object.fromEntries(new URL(request.url).searchParams));
  if (!options.success) {
    return Response.json({ error: "Invalid mode or limit." }, { status: 400 });
  }

  const matches = await getSimilarAlbums(getDatabase().db, albumId, options.data);
  if (!matches) return Response.json({ error: "Album not found." }, { status: 404 });
  return Response.json({ albumId, mode: options.data.mode, matches });
}
