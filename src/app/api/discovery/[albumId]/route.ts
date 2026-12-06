import { getDatabase } from "@/db";
import { isRecordId } from "@/lib/admin-dashboard";
import { AlbumNotFound } from "@/lib/enrichment/catalog";
import { fetchExternalDiscovery } from "@/lib/enrichment/discovery";

export async function GET(_request: Request, { params }: { params: Promise<{ albumId: string }> }) {
  const { albumId } = await params;
  if (!isRecordId(albumId)) return Response.json({ error: "Invalid album ID." }, { status: 400 });

  try {
    return Response.json(await fetchExternalDiscovery(getDatabase().db, albumId));
  } catch (error) {
    if (error instanceof AlbumNotFound) return Response.json({ error: error.message }, { status: 404 });
    throw error;
  }
}
