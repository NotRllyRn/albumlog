import { z } from "zod";

import { getListenToPage, getNearbyListenTo, listenToPaginationInput } from "@/lib/public-discovery";
import { similarityModes } from "@/lib/similarity";

const nearQuery = z.object({ nearAlbumId: z.guid(), mode: z.enum(similarityModes).default("hybrid") });

export async function GET(request?: Request) {
  const params = request ? new URL(request.url).searchParams : null;
  if (params?.has("nearAlbumId")) {
    const options = nearQuery.safeParse(Object.fromEntries(params));
    if (!options.success) return Response.json({ error: "Invalid album ID or mode." }, { status: 400 });
    const matches = await getNearbyListenTo(options.data.nearAlbumId, options.data.mode);
    if (!matches) return Response.json({ error: "Album not found." }, { status: 404 });
    return Response.json({ matches }, { headers: { "Cache-Control": "no-store" } });
  }
  const options = listenToPaginationInput.safeParse({
    page: params?.get("page") ?? undefined,
    limit: params?.get("limit") ?? undefined,
    pageSize: params?.get("pageSize") ?? undefined,
  });
  if (!options.success) {
    return Response.json({ error: "Invalid page or page size." }, { status: 400 });
  }
  const q = params?.get("q")?.trim().slice(0, 120) ?? "";
  return Response.json(await getListenToPage(options.data.page, options.data.limit, q), {
    headers: { "Cache-Control": "no-store" },
  });
}
