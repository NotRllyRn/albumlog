import { ArrowLeft } from "lucide-react";
import type { Metadata } from "next";
import { cookies } from "next/headers";
import Link from "next/link";
import { notFound } from "next/navigation";
import { cache } from "react";

import { LikeButton } from "@/components/public/like-button";
import { PostMarkdown } from "@/components/public/post-markdown";
import { editorialExcerpt, formatPostDate, readingTime } from "@/lib/editorial-format";
import { hashVisitorToken, visitorCookie } from "@/lib/likes";
import { getPublicPost } from "@/lib/lists-posts";

type Props = { params: Promise<{ slug: string }> };

const loadPost = cache(async (slug: string) => {
  if (slug.length > 255 || slug.includes("\0")) return null;
  const visitorHash = hashVisitorToken((await cookies()).get(visitorCookie)?.value);
  return getPublicPost(slug, visitorHash);
});

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const post = await loadPost((await params).slug);
  return { title: post?.title ?? "Post not found", description: post?.excerpt ? editorialExcerpt(post.excerpt, 160) : undefined };
}

export default async function PostPage({ params }: Props) {
  const post = await loadPost((await params).slug);
  if (!post) notFound();
  const date = post.publishedAt ?? post.createdAt;

  return (
    <article className="editorial-page editorial-journal">
      <Link href="/posts" className="back-link"><ArrowLeft aria-hidden /> All posts</Link>
      <header className="editorial-header">
        <div className="editorial-meta">
          <time dateTime={date.toISOString()}>{formatPostDate(date)}</time>
          <span>{readingTime(post.bodyMd)} min read</span>
        </div>
        <h1>{post.title}</h1>
        {post.excerpt && <p className="editorial-intro">{post.excerpt}</p>}
      </header>
      <PostMarkdown body={post.bodyMd} albums={post.embeddedAlbums} />
      <footer className="editorial-post-footer">
        <LikeButton targetType="post" targetId={post.id} liked={post.visitorLiked} count={post.likeCount} />
      </footer>
    </article>
  );
}
