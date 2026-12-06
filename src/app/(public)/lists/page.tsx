import type { Metadata } from "next";
import Link from "next/link";
import { connection } from "next/server";

import { CoverArt } from "@/components/public/cover-art";
import { editorialExcerpt } from "@/lib/editorial-format";
import { getPublicListArchive } from "@/lib/lists-posts";

export const metadata: Metadata = { title: "Lists" };

export default async function ListsPage() {
  await connection();
  const lists = await getPublicListArchive();

  return (
    <section className="editorial-page">
      <header className="editorial-header"><h1>Lists</h1></header>
      {lists.length ? (
        <ul className="editorial-list-index">
          {lists.map((list) => (
            <li key={list.id}>
              <Link className="editorial-list-entry" href={`/lists/${encodeURIComponent(list.slug)}`}>
                <div>
                  <div className="editorial-meta">
                    <span className="editorial-badge">{list.ranked ? "Ranked" : "Unranked"}</span>
                    <span>{list.albumCount} {list.albumCount === 1 ? "album" : "albums"}</span>
                  </div>
                  <h2>{list.title}</h2>
                  {list.description && <p>{editorialExcerpt(list.description)}</p>}
                </div>
                {list.covers.length > 0 && (
                  <div className="editorial-cover-strip" aria-hidden="true">
                    {list.covers.map((album) => (
                      <div key={album.position} className="editorial-cover"><CoverArt album={album} artists={[]} /></div>
                    ))}
                  </div>
                )}
              </Link>
            </li>
          ))}
        </ul>
      ) : <p className="editorial-empty">No lists published yet.</p>}
    </section>
  );
}
