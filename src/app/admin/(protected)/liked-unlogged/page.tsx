import type { Metadata } from "next";

import { getDatabase } from "@/db";
import { LikedUnloggedManager } from "@/components/admin/liked-unlogged-manager";
import { requireAdminPage } from "@/lib/auth";
import { getLikedUnloggedReport } from "@/lib/liked-unlogged";

export const metadata: Metadata = { title: "Liked unlogged · albumlog" };

export default async function LikedUnloggedPage() {
  await requireAdminPage();
  return <LikedUnloggedManager initialReport={await getLikedUnloggedReport(getDatabase().db)} />;
}
