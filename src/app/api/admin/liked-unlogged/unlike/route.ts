import { getDatabase } from "@/db";
import { cmsResponse, guardCms, readCmsInput } from "@/lib/cms-api";
import { getLikedUnloggedReport, likedUnloggedUnlikeInput, removeLikedSongsForUnloggedAlbum } from "@/lib/liked-unlogged";
import { getSpotifyClient } from "@/lib/spotify";

export async function POST(request: Request) {
  const blocked = await guardCms(request, "json");
  if (blocked) return blocked;

  const input = await readCmsInput(request, likedUnloggedUnlikeInput);
  if (!input.ok) return input.response;
  return cmsResponse(async () => {
    const { db } = getDatabase();
    const { removedTracks } = await removeLikedSongsForUnloggedAlbum(db, getSpotifyClient(), input.data.spotifyId);
    const report = await getLikedUnloggedReport(db);
    return { removedTracks, report };
  });
}
