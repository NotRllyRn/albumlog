import { randomBytes } from "node:crypto";
import { cookies } from "next/headers";

import { adminCookieOptions, adminJson, getAdminSession, requireSameOrigin } from "@/lib/auth";
import { spotifyAuthorizeUrl } from "@/lib/spotify";
import { saveSpotifyState, spotifyAdminError, spotifyCallbackPath, spotifyStateCookie, spotifyStateMaxAge } from "@/lib/spotify-admin";

export async function GET(request: Request) {
  try {
    const session = await getAdminSession();
    if (!session) return adminJson({ error: "Authentication required." }, 401);
    const blocked = requireSameOrigin(request, true);
    if (blocked) return blocked;

    const state = randomBytes(32).toString("hex");
    const location = spotifyAuthorizeUrl(state);
    await saveSpotifyState(session.id, state);
    (await cookies()).set(spotifyStateCookie, state, {
      ...adminCookieOptions(), path: spotifyCallbackPath, maxAge: spotifyStateMaxAge,
    });
    return new Response(null, { status: 302, headers: { Location: location, "Cache-Control": "no-store" } });
  } catch (error) {
    return spotifyAdminError(error);
  }
}
