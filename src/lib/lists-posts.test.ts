import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as adminList from "@/app/api/admin/lists/[id]/route";
import * as adminLists from "@/app/api/admin/lists/route";
import * as adminPost from "@/app/api/admin/posts/[id]/route";
import * as adminPosts from "@/app/api/admin/posts/route";
import { POST as previewPost } from "@/app/api/admin/posts/preview/route";
import { GET as getList } from "@/app/api/lists/[slug]/route";
import { GET as getLists } from "@/app/api/lists/route";
import { GET as getPost } from "@/app/api/posts/[slug]/route";
import { GET as getPosts } from "@/app/api/posts/route";
import { getDatabase } from "@/db";
import { albumArtists, albums, artists, likes } from "@/db/schema";
import { getPublicListArchive, getPublicPostArchive } from "@/lib/lists-posts";
import { parseAlbumEmbeds } from "@/lib/post-embeds";

const { auth } = vi.hoisted(() => ({ auth: { signedIn: false } }));
vi.mock("@/lib/auth", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/auth")>();
  return { ...real, requireAdminApi: async () => auth.signedIn ? null : real.adminJson({ error: "Unauthorized" }, 401) };
});

const origin = "http://albumlog.test";
const dbUrl = process.env.ALBUMLOG_TEST_CONTENT_DATABASE_URL;
const idContext = (id: string) => ({ params: Promise.resolve({ id }) });
const slugContext = (slug: string) => ({ params: Promise.resolve({ slug }) });

function request(method: string, collection: string, data?: unknown, headers: HeadersInit = {}) {
  const options = new Headers({ Origin: origin });
  const body = data === undefined ? undefined : JSON.stringify(data);
  if (body !== undefined) options.set("Content-Type", "application/json");
  new Headers(headers).forEach((value, key) => options.set(key, value));
  return new Request(`${origin}/api/${collection}`, { method, headers: options, body });
}

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", origin);
  auth.signedIn = false;
});
afterEach(() => vi.unstubAllEnvs());

describe("content embed parsing", () => {
  it("returns unique Unicode slugs and skips malformed tokens", () => {
    expect(parseAlbumEmbeds("Hi [[album:a-1]], [[album:情熱-2]]\n[[album:a-1]] [[album:constructor]]")).toEqual([
      "a-1", "情熱-2", "constructor",
    ]);
    expect(parseAlbumEmbeds("[[album:]] [[track:test]] [[album:../test]] [[album:a b]] [[album:-x]] [[album:y-]]")).toEqual([]);
  });
});

describe.each([
  { name: "list", collection: adminLists, detail: adminList },
  { name: "post", collection: adminPosts, detail: adminPost },
])("$name administration guards", ({ name, collection, detail }) => {
  const path = "admin/" + name + "s";
  const context = idContext(randomUUID());

  it("requires a session for every route", async () => {
    const responses = await Promise.all([
      collection.GET(request("GET", path)), collection.POST(request("POST", path, {})),
      detail.GET(request("GET", path), context), detail.PATCH(request("PATCH", path, {}), context),
      detail.DELETE(request("DELETE", path), context),
    ]);
    expect(responses.map(({ status }) => status)).toEqual([401, 401, 401, 401, 401]);
  });

  it("blocks cross-origin calls, invalid route UUIDs and non-JSON write bodies", async () => {
    auth.signedIn = true;
    const cross = { Origin: "https://external.test" };
    expect((await collection.GET(request("GET", path, undefined, cross))).status).toBe(403);
    expect((await collection.POST(request("POST", path, {}, cross))).status).toBe(403);
    expect((await detail.PATCH(request("PATCH", path, {}, cross), context)).status).toBe(403);
    expect((await detail.DELETE(request("DELETE", path, undefined, cross), context)).status).toBe(403);

    const invalid = idContext(randomUUID() + "\n");
    expect((await detail.GET(request("GET", path), invalid)).status).toBe(400);
    expect((await detail.PATCH(request("PATCH", path, {}), invalid)).status).toBe(400);
    expect((await detail.DELETE(request("DELETE", path), invalid)).status).toBe(400);

    const contentType = { "Content-Type": "text/plain" };
    expect((await collection.POST(request("POST", path, {}, contentType))).status).toBe(415);
    expect((await detail.PATCH(request("PATCH", path, {}, contentType), context)).status).toBe(415);
  });
});

describe("content input validation", () => {
  it("rejects malformed relations, colliding positions, and invalid Markdown fields", async () => {
    auth.signedIn = true;
    const id = randomUUID();
    for (const input of [
      { title: "" }, { title: "List", slug: "bad/path" }, { title: "List", items: [{ albumId: "no", position: 0 }] },
      { title: "List", items: [{ albumId: id, position: -1 }] },
      { title: "List", items: [{ albumId: id, position: 0 }, { albumId: id, position: 0 }] },
    ]) {
      expect((await adminLists.POST(request("POST", "admin/lists", input))).status).toBe(400);
    }
    for (const input of [
      { title: "Post" }, { title: "Post", bodyMd: null }, { title: "Post", bodyMd: "\0" },
      { title: "Post", bodyMd: "", publishedAt: "2025-01-01" }, { title: "Post", bodyMd: "", published: "true" },
    ]) {
      expect((await adminPosts.POST(request("POST", "admin/posts", input))).status).toBe(400);
    }
  });
});

// Dedicated, migrated database. This suite resets content and albums.
describe.skipIf(!dbUrl)("list and post routes with PostgreSQL", () => {
  let db: ReturnType<typeof getDatabase>["db"];
  beforeEach(async () => {
    vi.stubEnv("DATABASE_URL", dbUrl);
    auth.signedIn = true;
    db = getDatabase().db;
    await db.execute(sql`truncate lists, posts, albums, artists cascade`);
  });

  afterAll(async () => {
    vi.stubEnv("DATABASE_URL", dbUrl);
    await getDatabase().pool.end();
    vi.unstubAllEnvs();
  });

  it("replaces ordered list items atomically and hides draft lists and private albums", async () => {
    const [visible, queued, hidden] = await db.insert(albums).values([
      { slug: "archive-album", title: "Archive Album", status: "reviewed" },
      { slug: "queue-album", title: "Queued Album", status: "listen_to" },
      { slug: "hidden-album", title: "Hidden Album", hidden: true },
    ]).returning();
    const [artist] = await db.insert(artists).values({ slug: "artist", name: "Artist" }).returning();
    await db.insert(albumArtists).values({ albumId: visible.id, artistId: artist.id, position: 0 });
    const items = [
      { albumId: visible.id.toUpperCase(), position: 3, blurb: "Archive pick" },
      { albumId: queued.id, position: 0 },
      { albumId: hidden.id, position: 2 },
    ];
    const created = await adminLists.POST(request("POST", "admin/lists", { title: "Staff Picks", published: false, items }));
    expect(created.status).toBe(201);
    const { list } = await created.json();
    expect(list).toMatchObject({
      slug: "staff-picks", published: false, items: [{ position: 0 }, { position: 2 }, { position: 3 }],
    });
    const context = idContext(list.id);
    const slug = slugContext("staff-picks");
    const adminRequest = (method: string, data?: unknown) => request(method, "admin/lists/" + list.id, data);
    const publicRequest = () => request("GET", "lists/staff-picks");
    expect((await getList(publicRequest(), slug)).status).toBe(404);
    expect(await (await getLists()).json()).toEqual({ lists: [] });
    expect(await getPublicListArchive()).toEqual([]);
    expect(await (await adminLists.GET(request("GET", "admin/lists"))).json()).toMatchObject({ lists: [{ id: list.id }] });

    expect((await adminList.PATCH(adminRequest("PATCH", { title: "Changed", items: [{ albumId: randomUUID(), position: 0 }] }), context))
      .status).toBe(400);
    expect(await (await adminList.GET(adminRequest("GET"), context)).json()).toMatchObject({
      list: { title: "Staff Picks", items: [{ albumId: queued.id }, { albumId: hidden.id }, { albumId: visible.id }] },
    });
    expect((await adminList.PATCH(adminRequest("PATCH", { published: true }), context)).status).toBe(200);
    expect(await (await getList(publicRequest(), slug)).json()).toMatchObject({
      items: [
        { album: { slug: "queue-album" } },
        { blurb: "Archive pick", album: { slug: "archive-album", artists: [{ slug: "artist" }] } },
      ],
    });
    expect(await getPublicListArchive()).toMatchObject([{
      albumCount: 2, covers: [{ slug: "queue-album" }, { slug: "archive-album" }],
    }]);
    const replaced = await adminList.PATCH(adminRequest("PATCH", { items: [{ albumId: visible.id, position: 7 }] }), context);
    expect(await replaced.json()).toMatchObject({ list: { items: [{ albumId: visible.id, position: 7, blurb: null }] } });
    expect(await (await adminList.DELETE(adminRequest("DELETE"), context)).json()).toEqual({ deleted: true });
    expect((await getList(publicRequest(), slug)).status).toBe(404);
  });

  it("keeps drafts private, allocates unique post slugs, and resolves only public album embeds", async () => {
    const content = await db.insert(albums).values([
      { slug: "visible", title: "Visible", status: "reviewed" },
      { slug: "hidden", title: "Hidden", hidden: true },
      { slug: "in-progress", title: "In Progress", status: "in_progress" },
    ]).returning();
    const bodyMd = "[[album:visible]] [[album:hidden]] [[album:in-progress]] [[album:missing]]";
    const create = () => adminPosts.POST(request("POST", "admin/posts", { title: "On Records", bodyMd, excerpt: "Intro" }));
    const responses = await Promise.all([create(), create()]);
    const created = await Promise.all(responses.map((response) => response.json()));
    expect(created.map(({ post }) => post.slug).sort()).toEqual(["on-records", "on-records-2"]);
    const { post } = created.find(({ post }) => post.slug === "on-records")!;
    expect(await (await getPosts()).json()).toEqual({ posts: [] });
    const slug = slugContext(post.slug);
    const context = idContext(post.id);
    const publicRequest = request("GET", "posts/" + post.slug);
    const adminRequest = (method: string, data?: unknown) => request(method, "admin/posts/" + post.id, data);
    expect((await getPost(publicRequest, slug)).status).toBe(404);
    expect(await (await adminPost.GET(adminRequest("GET"), context)).json()).toMatchObject({ post: { bodyMd, published: false } });

    const published = await adminPost.PATCH(adminRequest("PATCH", { published: true, publishedAt: "2025-09-15T15:00:00+02:00" }), context);
    expect(await published.json()).toMatchObject({ post: { published: true, publishedAt: "2025-09-15T13:00:00.000Z" } });
    const result = await (await getPost(publicRequest, slug)).json();
    expect(result).toMatchObject({
      bodyMd, excerpt: "Intro", embeddedAlbums: { visible: { id: content[0].id } }, visitorLiked: false, likeCount: 0,
    });
    expect(Object.keys(result.embeddedAlbums)).toEqual(["visible"]);
    const preview = await previewPost(request("POST", "admin/posts/preview", { slugs: ["visible", "hidden", "missing"] }));
    expect(await preview.json()).toMatchObject({ albums: [{ slug: "visible" }] });

    await db.insert(likes).values([
      { postId: post.id, visitorHash: "visitor-one" },
      { postId: post.id, visitorHash: "visitor-two" },
      { postId: created.find(({ post: candidate }) => candidate.id !== post.id)!.post.id, visitorHash: "visitor-one" },
      { albumId: content[0].id, visitorHash: "visitor-one" },
    ]);
    expect(await getPublicPostArchive()).toMatchObject([{ id: post.id, likeCount: 2 }]);
    const index = await (await getPosts()).json();
    expect(index.posts).toHaveLength(1);
    expect(index.posts[0]).toMatchObject({ id: post.id, excerpt: "Intro" });
    expect(index.posts[0]).not.toHaveProperty("bodyMd");
    expect(await (await adminPost.DELETE(adminRequest("DELETE"), context)).json()).toEqual({ deleted: true });
    expect((await getPost(publicRequest, slug)).status).toBe(404);
  });
});
