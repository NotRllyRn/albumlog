import { getDatabase } from "@/db";
import { cmsResponse, guardCms } from "@/lib/cms-api";
import { getLikedUnloggedReport } from "@/lib/liked-unlogged";

export async function GET(request: Request) {
  const blocked = await guardCms(request);
  return blocked ?? cmsResponse(() => getLikedUnloggedReport(getDatabase().db));
}
