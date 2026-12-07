import { getDatabase } from "@/db";
import { guardCms } from "@/lib/cms-api";
import { getLikedUnloggedReport } from "@/lib/liked-unlogged";
import { runSpotifyLikedTracksSync } from "@/lib/scheduler";
import { spotifyAdminResponse } from "@/lib/spotify-admin";

export async function POST(request: Request) {
  const blocked = await guardCms(request, "write");
  return blocked ?? spotifyAdminResponse(async () => {
    const { skipped } = await runSpotifyLikedTracksSync({ forceFull: true });
    return { ...await getLikedUnloggedReport(getDatabase().db), skipped };
  });
}
