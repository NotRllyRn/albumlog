import { guardCms } from "@/lib/cms-api";
import { runSpotifyLikedTracksSync } from "@/lib/scheduler";
import { spotifyAdminResponse } from "@/lib/spotify-admin";

export async function POST(request: Request) {
  const blocked = await guardCms(request, "write");
  return blocked ?? spotifyAdminResponse(() => runSpotifyLikedTracksSync({ forceFull: true }));
}
