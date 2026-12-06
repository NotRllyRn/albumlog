import type { Metadata } from "next";
import Link from "next/link";
import { connection } from "next/server";

import { editorialExcerpt, formatPostDate, readingTime } from "@/lib/editorial-format";
import { getPublicPostArchive } from "@/lib/lists-posts";

export const metadata: Metadata = { title: "Posts" };

export default async function PostsPage() {
  await connection();
  const posts = await getPublicPostArchive();

  return (
    <section className="editorial-page editorial-journal">
      <header className="editorial-header"><h1>Posts</h1></header>
      {posts.length ? (
        <ul className="editorial-post-index">
          {posts.map((post) => {
            const date = post.publishedAt ?? post.createdAt;
            return (
              <li key={post.id}>
                <time dateTime={date.toISOString()}>{formatPostDate(date)}</time>
                <div>
                  <h2><Link href={`/posts/${encodeURIComponent(post.slug)}`}>{post.title}</Link></h2>
                  {post.excerpt && <p>{editorialExcerpt(post.excerpt)}</p>}
                  <div className="editorial-meta">
                    <span>{readingTime(post.bodyMd)} min read</span>
                    <span>{post.likeCount} {post.likeCount === 1 ? "like" : "likes"}</span>
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      ) : <p className="editorial-empty">No posts published yet.</p>}
    </section>
  );
}
