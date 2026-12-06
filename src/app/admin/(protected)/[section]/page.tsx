import { ChevronRight, Plus } from "lucide-react";
import { desc } from "drizzle-orm";
import Link from "next/link";
import { notFound } from "next/navigation";

import { Button } from "@/components/ui/button";
import { getDatabase } from "@/db";
import { albums, artists, lists, posts } from "@/db/schema";
import { requireAdminPage } from "@/lib/auth";

const sections = {
  albums: { title: "Albums", table: albums, name: albums.title },
  artists: { title: "Artists", table: artists, name: artists.name },
  lists: { title: "Lists", table: lists, name: lists.title },
  posts: { title: "Posts", table: posts, name: posts.title },
};

export default async function AdminSection({ params }: { params: Promise<{ section: string }> }) {
  await requireAdminPage();
  const { section } = await params;
  if (!Object.hasOwn(sections, section)) notFound();

  const { title, table, name } = sections[section as keyof typeof sections];
  const { db } = getDatabase();
  const rows = await db.select({ id: table.id, name }).from(table).orderBy(desc(table.updatedAt), table.id).limit(50);
  const isAlbums = section === "albums";

  return (
    <section>
      <header className="mb-5 flex flex-wrap items-end justify-between gap-3">
        <h1 className="admin-display text-5xl leading-none">{title}</h1>
        {isAlbums && (
          <Button variant="outline" className="h-11" asChild>
            <Link href="/admin/albums/new"><Plus aria-hidden />Add album</Link>
          </Button>
        )}
      </header>
      {rows.length === 50 && <p className="mb-3 text-muted-foreground">Showing the 50 most recently updated.</p>}
      {rows.length ? (
        <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
          {rows.map((row) => (
            <li key={row.id}>
              {isAlbums ? (
                <Link href={`/admin/albums/${row.id}`}
                  className="flex min-h-11 items-center justify-between gap-3 px-4 py-2 hover:bg-muted">
                  <span className="min-w-0 break-words">{row.name}</span>
                  <ChevronRight size={16} aria-hidden className="shrink-0 text-muted-foreground" />
                </Link>
              ) : <div className="px-4 py-3 break-words">{row.name}</div>}
            </li>
          ))}
        </ul>
      ) : <p className="text-muted-foreground">No {section} yet.</p>}
    </section>
  );
}
