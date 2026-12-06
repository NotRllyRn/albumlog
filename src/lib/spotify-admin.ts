import { and, eq, gt, lt, sql } from "drizzle-orm";

import { getDatabase } from "@/db";
import { appSettings } from "@/db/schema";
import { adminJson } from "@/lib/auth";
import { CmsError } from "@/lib/cms-api";
import { isSpotifyError } from "@/lib/spotify";

export const spotifyStateCookie = "albumlog_spotify_state";
export const spotifyCallbackPath = "/api/admin/spotify/callback";

const stateKey = "spotify_oauth_state:";
export const spotifyStateMaxAge = 600;

export async function saveSpotifyState(sessionId: string, state: string) {
  const { db } = getDatabase();
  const now = new Date(Date.now());
  await db.transaction(async (tx) => {
    await tx.delete(appSettings).where(and(
      sql`starts_with(${appSettings.key}, ${stateKey})`,
      lt(appSettings.updatedAt, new Date(now.getTime() - spotifyStateMaxAge * 1_000)),
    ));
    await tx.insert(appSettings).values({ key: stateKey + sessionId, value: state, updatedAt: now })
      .onConflictDoUpdate({ target: appSettings.key, set: { value: state, updatedAt: now } });
  });
}

export async function consumeSpotifyState(sessionId: string, state: string) {
  const { db } = getDatabase();
  const [consumed] = await db.delete(appSettings).where(and(
    eq(appSettings.key, stateKey + sessionId),
    sql`${appSettings.value} = to_jsonb(${state}::text)`,
    gt(appSettings.updatedAt, new Date(Date.now() - spotifyStateMaxAge * 1_000)),
  )).returning({ key: appSettings.key });
  return Boolean(consumed);
}

export async function spotifyAdminResponse(action: () => Promise<unknown>) {
  try {
    return adminJson(await action());
  } catch (error) {
    return spotifyAdminError(error);
  }
}

export function spotifyAdminError(error: unknown) {
  if (error instanceof CmsError) return adminJson({ error: error.message }, error.status);
  if (isSpotifyError(error)) {
    const headers = error.retryAt ? { "Retry-After": String(Math.max(1, Math.ceil((error.retryAt - Date.now()) / 1000))) } : undefined;
    const status = [429, 503, 504].includes(error.status) ? error.status : 502;
    return adminJson({ error: error.message }, status, headers);
  }
  console.error("Admin Spotify action failed");
  return adminJson({ error: "Could not complete the Spotify action." }, 500);
}
