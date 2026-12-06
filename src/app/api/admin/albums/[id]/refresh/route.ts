import { queueAlbumRefresh } from "@/lib/admin-cms";
import { isRecordId } from "@/lib/admin-dashboard";
import { cmsResponse, guardCms, invalidId, type IdContext } from "@/lib/cms-api";

export async function POST(request: Request, { params }: IdContext) {
  const blocked = await guardCms(request, "write");
  if (blocked) return blocked;

  const { id } = await params;
  if (!isRecordId(id)) return invalidId("album");

  return cmsResponse(() => queueAlbumRefresh(id), 202);
}
