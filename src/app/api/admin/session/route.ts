import { adminJson, requireAdminApi } from "@/lib/auth";

export async function GET() {
  const blocked = await requireAdminApi();
  if (blocked) return blocked;

  return adminJson({ authenticated: true });
}
