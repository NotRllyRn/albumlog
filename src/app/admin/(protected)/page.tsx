import { DashboardClient } from "@/components/admin/dashboard-client";
import { getDashboardData } from "@/lib/admin-dashboard";
import { requireAdminPage } from "@/lib/auth";
import { discogsConfigured } from "@/lib/enrichment/discogs";
import { getVinylVisionConfig } from "@/lib/enrichment/vinyl-vision";
import { refreshSpotifyPlaybackIfStale } from "@/lib/scheduler";

export default async function AdminDashboard() {
  await requireAdminPage();
  await refreshSpotifyPlaybackIfStale(5_000);
  const spotifyConfigured = Boolean(process.env.SPOTIFY_CLIENT_ID && process.env.SPOTIFY_CLIENT_SECRET);
  return (
    <DashboardClient
      data={await getDashboardData()}
      spotifyConfigured={spotifyConfigured}
      discogsConfigured={discogsConfigured()}
      vinylVisionConfigured={getVinylVisionConfig().configured}
    />
  );
}
