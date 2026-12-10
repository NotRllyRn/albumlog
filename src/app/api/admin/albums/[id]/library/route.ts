import { eq } from "drizzle-orm";
import { z } from "zod";

import { getDatabase } from "@/db";
import { albums } from "@/db/schema";
import { deleteAlbumInTransaction } from "@/lib/admin-cms";
import { isRecordId } from "@/lib/admin-dashboard";
import { adminJson, requireAdminApi } from "@/lib/auth";
import { CmsError, guardCms, invalidId, readCmsInput, type IdContext } from "@/lib/cms-api";
import { runWithSpotifyLibrary } from "@/lib/scheduler";
import { isSpotifyAlbumId } from "@/lib/spotify";
import { spotifyAdminResponse } from "@/lib/spotify-admin";

const libraryInput = z.strictObject({ action: z.enum(["save", "remove"]) });

export async function GET(_request: Request, { params }: IdContext) {
  const blocked = await requireAdminApi();
  if (blocked) return blocked;

  const { id } = await params;
  if (!isRecordId(id)) return invalidId("album");

  const { db } = getDatabase();
  const [album] = await db.select({ spotifyId: albums.spotifyId }).from(albums).where(eq(albums.id, id));
  if (!album) return adminJson({ error: "Album not found." }, 404);
  if (!isSpotifyAlbumId(album.spotifyId)) {
    return adminJson({ inLibrary: false, checked: true, reason: "no_spotify_id" });
  }

  try {
    const inLibrary = await runWithSpotifyLibrary((spotify) => spotify.containsSavedAlbum(album.spotifyId!));
    return adminJson({ inLibrary, checked: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not check Spotify library.";
    return adminJson({ inLibrary: null, checked: false, error: message });
  }
}

export async function POST(request: Request, { params }: IdContext) {
  const blocked = await guardCms(request, "json");
  if (blocked) return blocked;

  const { id } = await params;
  if (!isRecordId(id)) return invalidId("album");

  const body = await readCmsInput(request, libraryInput);
  if (!body.ok) return body.response;

  return spotifyAdminResponse(() => runWithSpotifyLibrary(async (spotify) => {
    const { db } = getDatabase();
    return db.transaction(async (tx) => {
      const [album] = await tx.select({ spotifyId: albums.spotifyId }).from(albums).where(eq(albums.id, id)).for("update");
      if (!album) throw new CmsError("Album not found.", 404);

      if (!isSpotifyAlbumId(album.spotifyId)) throw new CmsError("This album needs a valid Spotify ID.", 400);
      if (body.data.action === "save") {
        await spotify.saveAlbumsToLibrary([album.spotifyId]);
        return { saved: true };
      }

      await spotify.removeAlbumsFromLibrary([album.spotifyId]);
      await deleteAlbumInTransaction(tx, id);
      return { deleted: true };
    });
  }));
}
