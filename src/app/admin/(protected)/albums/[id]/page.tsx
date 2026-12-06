import { eq } from "drizzle-orm";
import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import { notFound } from "next/navigation";

import { AdminArtwork } from "@/components/admin/admin-artwork";
import { getDatabase } from "@/db";
import { albums } from "@/db/schema";
import { adminAlbumFields, isRecordId } from "@/lib/admin-dashboard";
import { requireAdminPage } from "@/lib/auth";

const statusLabels = {
  listen_to: "Listen to",
  in_progress: "In progress",
  pending_review: "Pending review",
  reviewed: "Reviewed",
};

export default async function AdminAlbum({ params }: { params: Promise<{ id: string }> }) {
  await requireAdminPage();
  const { id } = await params;

  if (id === "new") {
    return (
      <section>
        <h1 className="admin-display text-5xl leading-none">Add album</h1>
        <p className="mt-3 text-muted-foreground">Manual album entry is coming with the album editor.</p>
      </section>
    );
  }

  if (!isRecordId(id)) notFound();
  const { db } = getDatabase();
  const [album] = await db.select({
    ...adminAlbumFields,
    rating: albums.rating,
    review: albums.reviewBody,
    notes: albums.notes,
    listenCount: albums.listenCount,
  }).from(albums).where(eq(albums.id, id));

  if (!album) notFound();

  return (
    <article className="max-w-3xl">
      <Link href="/admin" className="mb-4 inline-flex min-h-11 items-center gap-2 text-muted-foreground hover:text-foreground">
        <ArrowLeft size={16} aria-hidden />Dashboard
      </Link>
      <header className="flex items-center gap-4 sm:gap-6">
        <AdminArtwork url={album.coverUrl} className="w-20 sm:w-28" />
        <div className="min-w-0">
          <p className="mb-1 text-xs font-medium text-primary">{statusLabels[album.status]}</p>
          <h1 className="admin-display text-4xl leading-none break-words sm:text-5xl">{album.title}</h1>
          {album.artistName && <p className="mt-1.5 break-words text-muted-foreground">{album.artistName}</p>}
        </div>
      </header>
      <dl className="mt-6 flex gap-7 border-y border-border py-4">
        <div>
          <dt className="text-muted-foreground">Listens</dt>
          <dd className="font-mono tabular-nums">{album.listenCount}</dd>
        </div>
        {album.rating !== null && (
          <div>
            <dt className="text-muted-foreground">Rating</dt>
            <dd className="font-mono tabular-nums">{album.rating.toFixed(1)} / 10</dd>
          </div>
        )}
      </dl>
      {album.review && (
        <section className="mt-5">
          <h2 className="text-lg font-semibold">Review</h2>
          <p className="mt-2 break-words whitespace-pre-wrap">{album.review}</p>
        </section>
      )}
      {album.notes && (
        <section className="mt-5">
          <h2 className="text-lg font-semibold">Notes</h2>
          <p className="mt-2 break-words whitespace-pre-wrap">{album.notes}</p>
        </section>
      )}
    </article>
  );
}
