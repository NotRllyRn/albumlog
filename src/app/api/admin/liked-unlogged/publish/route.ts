import { getDatabase } from "@/db";
import { guardCms, readCmsInput } from "@/lib/cms-api";
import { getLikedUnloggedReport, likedUnloggedPublishInput, publishLikedUnloggedAlbum } from "@/lib/liked-unlogged";
import { getSpotifyClient } from "@/lib/spotify";
import { spotifyAdminResponse } from "@/lib/spotify-admin";

export async function POST(request: Request) {
  const blocked = await guardCms(request, "json");
  if (blocked) return blocked;

  const input = await readCmsInput(request, likedUnloggedPublishInput);
  if (!input.ok) return input.response;
  return spotifyAdminResponse(async () => {
    const { db } = getDatabase();
    const album = await publishLikedUnloggedAlbum(db, getSpotifyClient(), input.data);
    return { album, report: await getLikedUnloggedReport(db) };
  });
}
