import { timingSafeEqual } from "node:crypto";
import { cookies } from "next/headers";

import { adminCookieOptions, adminJson, getAdminSession } from "@/lib/auth";
import { getSpotifyClient } from "@/lib/spotify";
import { consumeSpotifyState, spotifyAdminError, spotifyCallbackPath, spotifyStateCookie } from "@/lib/spotify-admin";

const statePattern = /^[a-f0-9]{64}$/;
const validState = (state: string | null | undefined): state is string =>
  state?.length === 64 && statePattern.test(state);

export async function GET(request: Request) {
  const session = await getAdminSession();
  if (!session) return adminJson({ error: "Authentication required." }, 401);

  const params = new URL(request.url).searchParams;
  const state = params.get("state");
  const jar = await cookies();
  const expected = jar.get(spotifyStateCookie)?.value;
  if (!validState(state) || !validState(expected) ||
      !timingSafeEqual(Buffer.from(state), Buffer.from(expected))) {
    return adminJson({ error: "Invalid Spotify authorization state. Start again from Admin." }, 400);
  }

  try {
    if (!(await consumeSpotifyState(session.id, state))) {
      return adminJson({ error: "Invalid Spotify authorization state. Start again from Admin." }, 400);
    }
    jar.set(spotifyStateCookie, "", { ...adminCookieOptions(), path: spotifyCallbackPath, maxAge: 0 });
    const code = params.get("code");
    if (!code || params.has("error")) return adminJson({ error: "Spotify authorization was declined." }, 400);

    await getSpotifyClient().connect(code);
    return new Response(null, {
      status: 303, headers: { Location: "/admin", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
    });
  } catch (error) {
    return spotifyAdminError(error);
  }
}
