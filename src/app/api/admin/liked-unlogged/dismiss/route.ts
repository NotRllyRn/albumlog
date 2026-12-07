import { getDatabase } from "@/db";
import { cmsResponse, guardCms, readCmsInput } from "@/lib/cms-api";
import { getLikedUnloggedReport, likedUnloggedDismissInput, setLikedUnloggedDismissed } from "@/lib/liked-unlogged";

export async function POST(request: Request) {
  const blocked = await guardCms(request, "json");
  if (blocked) return blocked;

  const input = await readCmsInput(request, likedUnloggedDismissInput);
  if (!input.ok) return input.response;
  return cmsResponse(async () => {
    const { db } = getDatabase();
    await setLikedUnloggedDismissed(db, input.data.spotifyId, input.data.dismissed);
    return getLikedUnloggedReport(db);
  });
}
