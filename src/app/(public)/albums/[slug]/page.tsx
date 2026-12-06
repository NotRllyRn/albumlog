import { ArrowLeft } from "lucide-react";
import type { Metadata } from "next";
import { cookies } from "next/headers";
import Link from "next/link";
import { notFound } from "next/navigation";
import { cache } from "react";

import { AlbumDetail } from "@/components/public/album-detail";
import { toJson } from "@/components/public/types";
import { hashVisitorToken, visitorCookie } from "@/lib/likes";
import { getPublicAlbum } from "@/lib/public-catalog";

type Params = Promise<{ slug: string }>;

const loadAlbum = cache(async (slug: string) => {
  if (slug.length > 255 || slug.includes("\0")) return null;
  const visitorHash = hashVisitorToken((await cookies()).get(visitorCookie)?.value);
  return getPublicAlbum(slug, visitorHash);
});

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const album = await loadAlbum((await params).slug);
  if (!album) return { title: "Album not found" };
  return { title: `${album.title} by ${album.artists.map(({ name }) => name).join(", ") || "Unknown artist"}`, description: album.reviewBody?.slice(0, 160) ?? undefined };
}

export default async function AlbumPage({ params }: { params: Params }) {
  const album = await loadAlbum((await params).slug);
  if (!album) notFound();
  const data = toJson(album);

  return (
    <div className="album-page">
      <Link href="/" className="back-link"><ArrowLeft aria-hidden="true" /> Back to the crate</Link>
      <article className="album-page-sheet">
        <AlbumDetail album={data} detail={data} titleId="album-title" />
      </article>
    </div>
  );
}
