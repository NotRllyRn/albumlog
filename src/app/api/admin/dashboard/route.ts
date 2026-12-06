import { getDashboardData } from "@/lib/admin-dashboard";
import { adminJson, requireAdminApi } from "@/lib/auth";

export async function GET() {
  const unauthorized = await requireAdminApi();
  if (unauthorized) return unauthorized;

  return adminJson(await getDashboardData());
}
