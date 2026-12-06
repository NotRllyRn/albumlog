import { DashboardClient } from "@/components/admin/dashboard-client";
import { getDashboardData } from "@/lib/admin-dashboard";
import { requireAdminPage } from "@/lib/auth";

export default async function AdminDashboard() {
  await requireAdminPage();
  return <DashboardClient data={await getDashboardData()} />;
}
