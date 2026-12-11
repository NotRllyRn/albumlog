import { getDashboardData } from "@/lib/admin-dashboard";
import { adminJson, requireAdminApi } from "@/lib/auth";
import { refreshSpotifyPlaybackIfStale } from "@/lib/scheduler";

export async function GET() {
  const unauthorized = await requireAdminApi();
  if (unauthorized) return unauthorized;

  await refreshSpotifyPlaybackIfStale(5_000);
  return adminJson(await getDashboardData());
}
