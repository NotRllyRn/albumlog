import type { Metadata } from "next";

import { ListsManager } from "@/components/admin/lists-manager";
import { requireAdminPage } from "@/lib/auth";
import { getLists } from "@/lib/lists-posts";

export const metadata: Metadata = { title: "Lists" };

export default async function AdminListsPage() {
  await requireAdminPage();
  const lists = await getLists(false);
  return <ListsManager lists={lists.map(({ id, title, published }) => ({ id, title, published }))} />;
}
