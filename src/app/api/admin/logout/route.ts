import { adminJson, destroyAdminSession, requireAdminApi, requireSameOrigin } from "@/lib/auth";

export async function POST(request: Request) {
  const blocked = (await requireAdminApi()) ?? requireSameOrigin(request);
  if (blocked) return blocked;

  await destroyAdminSession();
  return adminJson({ authenticated: false });
}
