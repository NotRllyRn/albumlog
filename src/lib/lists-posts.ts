import { and, asc, count, desc, eq, inArray, lte, sql } from "drizzle-orm";
import { z } from "zod";

import { getDatabase } from "@/db";
import { albums, likes, listItems, lists, posts } from "@/db/schema";
import { isRecordId } from "@/lib/admin-dashboard";
import { CmsError } from "@/lib/cms-api";
import type { Transaction } from "@/lib/enrichment/catalog";
import { readLikeState } from "@/lib/likes";
import { albumSummaryFields, publicAlbum, withAlbumTaxonomy } from "@/lib/public-albums";
import { albumSlugPattern, parseAlbumEmbeds } from "@/lib/post-embeds";
import { isoTimestamp } from "@/lib/iso-timestamp";
import { claimSlug } from "@/lib/slug";

const text = z.string().refine((value) => !value.includes("\0"), "NUL characters are not allowed.");
const title = text.trim().min(1).max(500);
const slug = text.trim().max(255).regex(albumSlugPattern);
const albumId = z.string().refine(isRecordId, "Invalid UUID.").transform((id) => id.toLowerCase());
const itemsInput = z.array(z.strictObject({
  albumId,
  position: z.number().int().min(0).max(2147483647),
  blurb: text.max(50_000).nullable().optional(),
})).max(1000).refine(
  (items) => new Set(items.map((item) => item.position)).size === items.length,
  "Item positions must be unique.",
);

export const patchListInput = z.strictObject({
  title: title.optional(),
  slug: slug.optional(),
  description: text.max(50_000).nullable().optional(),
  ranked: z.boolean().optional(),
  published: z.boolean().optional(),
  items: itemsInput.optional(),
});
export const newListInput = patchListInput.required({ title: true });

export const patchPostInput = z.strictObject({
  title: title.optional(),
  slug: slug.optional(),
  excerpt: text.max(20_000).nullable().optional(),
  bodyMd: text.max(200_000).optional(),
  published: z.boolean().optional(),
  publishedAt: isoTimestamp.nullable().optional(),
});
export const newPostInput = patchPostInput.required({ title: true, bodyMd: true });

const readOnly = { isolationLevel: "repeatable read", accessMode: "read only" } as const;

export function getLists(publicOnly: boolean) {
  return getDatabase().db.select().from(lists)
    .where(publicOnly ? eq(lists.published, true) : undefined)
    .orderBy(desc(lists.createdAt), asc(lists.id));
}

export function getPublicListArchive() {
  const { db } = getDatabase();
  return db.transaction(async (tx) => {
    const published = await tx.select().from(lists).where(eq(lists.published, true))
      .orderBy(desc(lists.createdAt), asc(lists.id));
    const covers = tx.select({
      listId: listItems.listId,
      slug: albums.slug,
      title: albums.title,
      coverPath: albums.coverPath,
      coverUrl: albums.coverUrl,
      albumCount: sql<number>`count(*) over (partition by ${listItems.listId})`.mapWith(Number).as("album_count"),
      position: sql<number>`row_number() over (
        partition by ${listItems.listId} order by ${listItems.position}, ${listItems.id}
      )`.as("cover_position"),
    }).from(listItems).innerJoin(lists, eq(listItems.listId, lists.id))
      .innerJoin(albums, eq(listItems.albumId, albums.id))
      .where(and(eq(lists.published, true), publicAlbum)).as("covers");
    const rows = await tx.select().from(covers).where(lte(covers.position, 4))
      .orderBy(covers.listId, covers.position);
    const byList = Map.groupBy(rows, ({ listId }) => listId);
    return published.map((list) => {
      const covers = byList.get(list.id) ?? [];
      return { ...list, covers, albumCount: covers[0]?.albumCount ?? 0 };
    });
  }, readOnly);
}

export function getList(key: { id: string } | { slug: string }) {
  const { db } = getDatabase();
  const publicOnly = "slug" in key;
  return db.transaction(async (tx) => {
    const [list] = await tx.select().from(lists).where(publicOnly
      ? and(eq(lists.slug, key.slug), eq(lists.published, true))
      : eq(lists.id, key.id));
    return list ? readList(tx, list, publicOnly) : null;
  }, readOnly);
}

async function readList(tx: Transaction, list: typeof lists.$inferSelect, publicOnly: boolean) {
  const rows = await tx.select({ item: listItems, album: albumSummaryFields })
    .from(listItems).innerJoin(albums, eq(listItems.albumId, albums.id))
    .where(and(eq(listItems.listId, list.id), publicOnly ? publicAlbum : undefined))
    .orderBy(asc(listItems.position), asc(listItems.id));
  const albumRows = await withAlbumTaxonomy(tx, rows.map(({ album }) => album));
  return { ...list, items: rows.map(({ item }, index) => ({ ...item, album: albumRows[index] })) };
}

export function saveList({ items, ...fields }: z.infer<typeof patchListInput>, id?: string) {
  const { db } = getDatabase();
  return db.transaction(async (tx) => {
    let list;
    if (id) {
      [list] = await tx.update(lists).set({ ...fields, updatedAt: new Date() }).where(eq(lists.id, id)).returning();
      if (!list) throw new CmsError("List not found.", 404);
    } else {
      const title = fields.title!;
      if (fields.slug) {
        [list] = await tx.insert(lists).values({ ...fields, title, slug: fields.slug }).returning();
      } else {
        list = await claimSlug(title, "list", async (slug) => (
          await tx.insert(lists).values({ ...fields, title, slug }).onConflictDoNothing({ target: lists.slug }).returning()
        )[0]);
      }
    }

    if (items) {
      const ids = [...new Set(items.map((item) => item.albumId))];
      if (ids.length) {
        const existing = await tx.select({ id: albums.id }).from(albums).where(inArray(albums.id, ids))
          .orderBy(asc(albums.id)).for("key share");
        if (existing.length !== ids.length) throw new CmsError("A list item references an album that does not exist.");
      }
      await tx.delete(listItems).where(eq(listItems.listId, list.id));
      if (items.length) await tx.insert(listItems).values(items.map((item) => ({ ...item, listId: list.id })));
    }
    return readList(tx, list, false);
  });
}

export async function deleteList(id: string) {
  const [removed] = await getDatabase().db.delete(lists).where(eq(lists.id, id)).returning({ id: lists.id });
  if (!removed) throw new CmsError("List not found.", 404);
  return { deleted: true };
}

const postSummary = {
  id: posts.id, slug: posts.slug, title: posts.title, excerpt: posts.excerpt, published: posts.published,
  publishedAt: posts.publishedAt, createdAt: posts.createdAt, updatedAt: posts.updatedAt,
};

export function getPosts(publicOnly: boolean) {
  return getDatabase().db.select(postSummary).from(posts)
    .where(publicOnly ? eq(posts.published, true) : undefined)
    .orderBy(sql`${posts.publishedAt} desc nulls last`, desc(posts.createdAt), asc(posts.id));
}

export function getPublicPostArchive() {
  const { db } = getDatabase();
  return db.select({
    ...postSummary,
    bodyMd: posts.bodyMd,
    likeCount: count(likes.id),
  }).from(posts).leftJoin(likes, eq(likes.postId, posts.id)).where(eq(posts.published, true)).groupBy(posts.id)
    .orderBy(sql`${posts.publishedAt} desc nulls last`, desc(posts.createdAt), asc(posts.id));
}

function resolvePostAlbums(db: ReturnType<typeof getDatabase>["db"] | Transaction, slugs: string[]) {
  if (!slugs.length) return Promise.resolve([]);
  return db.select(albumSummaryFields).from(albums)
    .where(and(inArray(albums.slug, slugs), publicAlbum))
    .then((rows) => withAlbumTaxonomy(db, rows));
}

export async function getPostPreviewAlbums(slugs: string[]) {
  const rows = await resolvePostAlbums(getDatabase().db, slugs);
  return rows.map(({ id, slug, title, coverPath, coverUrl, releaseYear, rating, artists }) => ({
    id, slug, title, coverPath, coverUrl, releaseYear, rating, artists: artists.map(({ name }) => ({ name })),
  }));
}

export function getPublicPost(slug: string, visitorHash: string | null) {
  const { db } = getDatabase();
  return db.transaction(async (tx) => {
    const [post] = await tx.select().from(posts).where(and(eq(posts.slug, slug), eq(posts.published, true)));
    if (!post) return null;

    const embeds = await resolvePostAlbums(tx, parseAlbumEmbeds(post.bodyMd));
    const likeState = await readLikeState(tx, { postId: post.id }, visitorHash);
    return { ...post, embeddedAlbums: Object.fromEntries(embeds.map((album) => [album.slug, album])), ...likeState };
  }, readOnly);
}

export async function getPost(id: string) {
  const [post] = await getDatabase().db.select().from(posts).where(eq(posts.id, id));
  return post ?? null;
}

export function savePost(fields: z.infer<typeof patchPostInput>, id?: string) {
  const { db } = getDatabase();
  return db.transaction(async (tx) => {
    if (id) {
      const [previous] = await tx.select({ published: posts.published, publishedAt: posts.publishedAt })
        .from(posts).where(eq(posts.id, id)).for("update");
      if (!previous) throw new CmsError("Post not found.", 404);

      const published = fields.published ?? previous.published;
      const requestedDate = fields.publishedAt === undefined ? previous.publishedAt : fields.publishedAt;
      const publishedAt = requestedDate ?? (published ? new Date() : null);
      const [post] = await tx.update(posts).set({ ...fields, publishedAt, updatedAt: new Date() })
        .where(eq(posts.id, id)).returning();
      return post;
    }

    const title = fields.title!;
    const bodyMd = fields.bodyMd!;
    const values = { ...fields, title, bodyMd, publishedAt: fields.publishedAt ?? (fields.published ? new Date() : null) };
    if (fields.slug) {
      const [post] = await tx.insert(posts).values({ ...values, slug: fields.slug }).returning();
      return post;
    }
    return claimSlug(title, "post", async (slug) => (
      await tx.insert(posts).values({ ...values, slug }).onConflictDoNothing({ target: posts.slug }).returning()
    )[0]);
  });
}

export async function deletePost(id: string) {
  const [removed] = await getDatabase().db.delete(posts).where(eq(posts.id, id)).returning({ id: posts.id });
  if (!removed) throw new CmsError("Post not found.", 404);
  return { deleted: true };
}
