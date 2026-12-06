import type { Metadata } from "next";

import { PostsManager } from "@/components/admin/posts-manager";
import { requireAdminPage } from "@/lib/auth";
import { getPosts } from "@/lib/lists-posts";

export const metadata: Metadata = { title: "Posts" };

export default async function AdminPostsPage() {
  await requireAdminPage();
  const posts = await getPosts(false);
  return <PostsManager posts={posts.map(({ id, title, published }) => ({ id, title, published }))} />;
}
