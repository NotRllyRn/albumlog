import { notFound, redirect } from "next/navigation";

type Params = Promise<{ slug: string }>;

export default async function AlbumPage({ params }: { params: Params }) {
  const { slug } = await params;
  if (!slug || slug.length > 255 || slug.includes("\0")) notFound();
  redirect(`/?album=${encodeURIComponent(slug)}`);
}
