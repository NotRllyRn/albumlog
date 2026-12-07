import type { Metadata } from "next";

import { DuplicatesManager } from "@/components/admin/duplicates-manager";
import { getDuplicateReview } from "@/lib/admin-duplicates";
import { requireAdminPage } from "@/lib/auth";

export const metadata: Metadata = { title: "Duplicate editions" };

export default async function AdminDuplicatesPage() {
  await requireAdminPage();
  return <DuplicatesManager initialReview={await getDuplicateReview()} />;
}
