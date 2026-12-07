import { afterEach, describe, expect, it, vi } from "vitest";

import { getDatabase } from "@/db";
import { getAlbumGraphJson, getSimilarAlbums, searchByClapVibe } from "@/lib/similarity";

import { GET as similar } from "./[albumId]/route";
import { GET as graph } from "./graph/route";
import { GET as vibe } from "./vibe/route";

const { db } = vi.hoisted(() => ({ db: {} }));
vi.mock("@/db", () => ({ getDatabase: vi.fn(() => ({ db })) }));
vi.mock("@/lib/similarity", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/similarity")>(),
  getSimilarAlbums: vi.fn(),
  getAlbumGraphJson: vi.fn(),
  searchByClapVibe: vi.fn(),
}));

const albumId = "42aa9a20-f5dc-40f6-bcbd-ec8dd956311c";
const request = (path: string) => new Request(`http://albumlog.test/api/similarity/${path}`);
const context = (id: string) => ({ params: Promise.resolve({ albumId: id }) });

afterEach(() => vi.clearAllMocks());

describe("similarity routes", () => {
  it("rejects invalid album IDs and ranking options before querying the database", async () => {
    expect((await similar(request("bad-id"), context("bad-id"))).status).toBe(400);
    expect((await similar(request(`${albumId}?mode=unknown`), context(albumId))).status).toBe(400);
    expect((await similar(request(`${albumId}?limit=101`), context(albumId))).status).toBe(400);
    expect(getDatabase).not.toHaveBeenCalled();
  });

  it("returns 404 when the album is missing or filtered out", async () => {
    vi.mocked(getSimilarAlbums).mockResolvedValueOnce(null);
    const result = await similar(request(`${albumId}?includeHidden=true`), context(albumId));
    expect(result.status).toBe(404);
    expect(getSimilarAlbums).toHaveBeenCalledWith(db, albumId, { mode: "hybrid", limit: 10 });
  });

  it("returns an empty match set for a visible album without neighbors", async () => {
    vi.mocked(getSimilarAlbums).mockResolvedValueOnce([]);
    const result = await similar(request(`${albumId}?mode=metadata&limit=1`), context(albumId));
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ albumId, mode: "metadata", matches: [] });
    expect(getSimilarAlbums).toHaveBeenCalledWith(db, albumId, { mode: "metadata", limit: 1 });
  });

  it("validates graph options and returns the graph data", async () => {
    expect((await graph(request("graph?k=0"))).status).toBe(400);
    expect((await graph(request("graph?minSimilarity=1.1"))).status).toBe(400);
    expect((await graph(request("graph?minSimilarity="))).status).toBe(400);
    expect((await graph(request("graph?mode=mert"))).status).toBe(400);
    expect(getDatabase).not.toHaveBeenCalled();

    const data = { nodes: [], edges: [], modelCoverage: { metadata: 0, effnet: 0, clap: 0 } };
    vi.mocked(getAlbumGraphJson).mockResolvedValueOnce(JSON.stringify(data));
    const result = await graph(request("graph?mode=clap&k=2&minSimilarity=0.5&includeHidden=true"));
    expect(await result.json()).toEqual(data);
    expect(getAlbumGraphJson).toHaveBeenCalledWith(db, { mode: "clap", k: 2, minSimilarity: 0.5 });
  });

  it("includes links below 20% when the graph threshold is omitted", async () => {
    const data = { nodes: [], edges: [{ source: albumId, target: "neighbor", similarity: 0.1 }] };
    vi.mocked(getAlbumGraphJson).mockResolvedValueOnce(JSON.stringify(data));
    expect(await (await graph(request("graph"))).json()).toEqual(data);
    expect(getAlbumGraphJson).toHaveBeenCalledWith(db, { mode: "hybrid", k: 3, minSimilarity: 0 });
  });

  it("rejects missing, empty, or oversized vibe queries and invalid limits", async () => {
    for (const path of ["vibe", "vibe?q=%20", `vibe?q=${"x".repeat(4097)}`, "vibe?q=ambient&limit=0"]) {
      expect((await vibe(request(path))).status).toBe(400);
    }
    expect(getDatabase).not.toHaveBeenCalled();
  });

  it("returns a successful vibe fallback response", async () => {
    vi.mocked(searchByClapVibe).mockResolvedValueOnce({ matches: [], fallback: true });
    const result = await vibe(request("vibe?q=%20desert+jazz%20&limit=4"));
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ matches: [], fallback: true });
    expect(searchByClapVibe).toHaveBeenCalledWith(db, "desert jazz", { limit: 4 });
  });
});
