import type { ReactNode } from "react";

import { AdminShell } from "@/components/admin/admin-shell";
import { getPlaybackOverview } from "@/lib/admin-dashboard";
import { requireAdminPage } from "@/lib/auth";

export default async function ProtectedAdminLayout({ children }: { children: ReactNode }) {
  await requireAdminPage();
  const { enabled, live } = await getPlaybackOverview();

  return <AdminShell pollerEnabled={enabled} pollerLive={live}>{children}</AdminShell>;
}
