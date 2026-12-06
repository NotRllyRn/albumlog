import { ArrowLeft } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { cache } from "react";

import { EditorialAlbumCard } from "@/components/public/editorial-album-card";
import { editorialExcerpt } from "@/lib/editorial-format";
import { getList } from "@/lib/lists-posts";

type Props = { params: Promise<{ slug: string }> };
const loadList = cache((slug: string) => slug.length > 255 || slug.includes("\0") ? null : getList({ slug }));

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const list = await loadList((await params).slug);
  return { title: list?.title ?? "List not found", description: list?.description ? editorialExcerpt(list.description, 160) : undefined };
}

export default async function ListPage({ params }: Props) {
  const list = await loadList((await params).slug);
  if (!list) notFound();
  const Items = list.ranked ? "ol" : "ul";

  return (
    <article className="editorial-page">
      <Link href="/lists" className="back-link"><ArrowLeft aria-hidden /> All lists</Link>
      <header className="editorial-header">
        <div className="editorial-meta">
          <span className="editorial-badge">{list.ranked ? "Ranked" : "Unranked"}</span>
          <span>{list.items.length} {list.items.length === 1 ? "album" : "albums"}</span>
        </div>
        <h1>{list.title}</h1>
        {list.description && <p className="editorial-intro">{list.description}</p>}
      </header>
      {list.items.length ? (
        <Items className="editorial-list-items" role="list">
          {list.items.map(({ id, album, blurb }, index) => (
            <li key={id} className={list.ranked ? "editorial-ranked-item" : undefined}>
              {list.ranked && <span className="editorial-rank">{String(index + 1).padStart(2, "0")}</span>}
              <div className="editorial-list-item">
                <EditorialAlbumCard album={album} />
                {blurb && <p className="editorial-blurb">{blurb}</p>}
              </div>
            </li>
          ))}
        </Items>
      ) : <p className="editorial-empty">No albums in this list yet.</p>}
    </article>
  );
}
