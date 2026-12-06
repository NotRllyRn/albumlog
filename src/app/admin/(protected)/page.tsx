import { DashboardClient } from "@/components/admin/dashboard-client";
import { getDashboardData } from "@/lib/admin-dashboard";
import { requireAdminPage } from "@/lib/auth";

export default async function AdminDashboard() {
  await requireAdminPage();
  const spotifyConfigured = Boolean(process.env.SPOTIFY_CLIENT_ID && process.env.SPOTIFY_CLIENT_SECRET);
  return <DashboardClient data={await getDashboardData()} spotifyConfigured={spotifyConfigured} />;
}
