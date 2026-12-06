import { desc } from "drizzle-orm";
import { notFound } from "next/navigation";

import { getDatabase } from "@/db";
import { lists, posts } from "@/db/schema";
import { requireAdminPage } from "@/lib/auth";

export default async function AdminSection({ params }: { params: Promise<{ section: string }> }) {
  await requireAdminPage();
  const { section } = await params;
  if (section !== "lists" && section !== "posts") notFound();

  const table = section === "lists" ? lists : posts;
  const { db } = getDatabase();
  const rows = await db.select({ id: table.id, title: table.title }).from(table)
    .orderBy(desc(table.updatedAt), table.id).limit(50);

  return (
    <section>
      <h1 className="admin-display mb-5 text-5xl leading-none">{section === "lists" ? "Lists" : "Posts"}</h1>
      {rows.length === 50 && <p className="mb-3 text-muted-foreground">Showing the 50 most recently updated.</p>}
      {rows.length ? (
        <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
          {rows.map((row) => <li className="break-words px-4 py-3" key={row.id}>{row.title}</li>)}
        </ul>
      ) : <p className="text-muted-foreground">No {section} yet.</p>}
    </section>
  );
}
