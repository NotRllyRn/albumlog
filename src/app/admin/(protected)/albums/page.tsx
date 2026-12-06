import { ChevronLeft, ChevronRight, EyeOff, LockKeyhole, Plus, Search } from "lucide-react";
import Link from "next/link";

import { AdminArtwork } from "@/components/admin/admin-artwork";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { listAlbums } from "@/lib/admin-cms";
import { requireAdminPage } from "@/lib/auth";
import { albumQuery } from "@/lib/cms-input";
import { statusLabels } from "@/lib/cms-labels";
import { albumProviderFields, isProviderFieldLocked } from "@/lib/field-locks";
import { mediaUrl } from "@/lib/media-path";

type Params = { search?: string; status?: string; page?: string };

export default async function AdminAlbums({ searchParams }: { searchParams: Promise<Params> }) {
  await requireAdminPage();
  const params = await searchParams;
  const result = albumQuery.safeParse({
    search: params.search,
    status: params.status || undefined,
    page: params.page,
  });
  const filters = result.success ? result.data : { search: "", page: 1, limit: 25 };
  const { albums, page, limit, total } = await listAlbums(filters);
  const pages = Math.ceil(total / limit);

  function pageLink(next: number) {
    const query = new URLSearchParams({ page: String(next) });
    if (filters.search) query.set("search", filters.search);
    if (filters.status) query.set("status", filters.status);
    return `/admin/albums?${query}`;
  }

  return (
    <section>
      <header className="mb-5 flex flex-wrap items-end justify-between gap-3">
        <h1 className="admin-display text-5xl leading-none">Albums</h1>
        <Button asChild className="min-h-11">
          <Link href="/admin/albums/new"><Plus aria-hidden />Add album</Link>
        </Button>
      </header>
      <form action="/admin/albums" className="mb-4 grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto_auto]">
        <label className="sr-only" htmlFor="catalog-search">Search by album or artist</label>
        <Input id="catalog-search" name="search" type="search" placeholder="Search by album or artist"
          defaultValue={filters.search} className="h-11" />
        <label className="sr-only" htmlFor="status-filter">Filter by status</label>
        <select id="status-filter" name="status" defaultValue={filters.status ?? ""}
          className="h-11 rounded-md border border-input bg-card px-3 text-base md:text-sm">
          <option value="">All statuses</option>
          {Object.entries(statusLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
        <Button type="submit" variant="outline" className="min-h-11"><Search aria-hidden />Search</Button>
      </form>
      {albums.length ? (
        <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
          {albums.map((album) => {
            const locks = albumProviderFields.filter((field) => isProviderFieldLocked(album.lockedFields, field));
            const count = locks.length - Number(locks.includes("coverUrl") && locks.includes("coverPath"));
            return (
              <li key={album.id}>
                <Link href={`/admin/albums/${album.id}`}
                  className="group grid grid-cols-[3rem_minmax(0,1fr)_auto] items-center gap-3 px-3 py-2.5 hover:bg-muted sm:px-4">
                  <AdminArtwork url={mediaUrl(album.coverPath) ?? album.coverUrl} className="w-full" />
                  <div className="min-w-0">
                    <div className="break-words font-semibold">{album.title}</div>
                    {album.artistName && <div className="break-words text-muted-foreground">{album.artistName}</div>}
                    <div className="mt-1 flex flex-wrap gap-1.5">
                      <span className={`admin-cms-chip ${album.status === "pending_review" ? "bg-accent text-primary" : "bg-muted"}`}>
                        {statusLabels[album.status]}
                      </span>
                      {count > 0 && (
                        <span className="admin-cms-chip bg-[var(--admin-amber-bg)] text-[var(--admin-amber)]">
                          <LockKeyhole size={12} aria-hidden />{count} locked
                        </span>
                      )}
                      {album.hidden && <span className="admin-cms-chip bg-muted"><EyeOff size={12} aria-hidden />Hidden</span>}
                    </div>
                  </div>
                  <ChevronRight size={17} className="text-muted-foreground group-hover:text-primary" aria-hidden />
                </Link>
              </li>
            );
          })}
        </ul>
      ) : (
        <div className="rounded-lg border border-border bg-card p-5 text-muted-foreground">
          {total ? "No albums on this page." : filters.search || filters.status ? "No albums match these filters." : "No albums yet."}
        </div>
      )}
      {(pages > 1 || page > 1) && (
        <nav aria-label="Album pages" className="mt-4 flex flex-wrap items-center justify-between gap-2">
          <span className="font-mono text-xs text-muted-foreground">Page {page} of {Math.max(1, pages)}</span>
          <div className="flex gap-2">
            {page > 1 && <Button asChild variant="outline" className="min-h-11">
              <Link href={pageLink(page - 1)}><ChevronLeft aria-hidden />Previous</Link>
            </Button>}
            {page < pages && <Button asChild variant="outline" className="min-h-11">
              <Link href={pageLink(page + 1)}>Next<ChevronRight aria-hidden /></Link>
            </Button>}
          </div>
        </nav>
      )}
    </section>
  );
}
