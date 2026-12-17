import { describe, expect, it } from "vitest";

import { compactAlbumGraph, type AlbumGraph } from "@/lib/similarity";

describe("compactAlbumGraph", () => {
  it("packs indexed edge tuples, omits redundant coverUrl when coverPath exists, and never rounds edges up across threshold", () => {
    const graph: AlbumGraph = {
      nodes: [
        {
          id: "00000000-0000-4000-8000-000000000001",
          slug: "album-a",
          title: "Album A",
          status: "reviewed",
          coverPath: "a.jpg",
          coverUrl: "https://cdn.example/a.jpg",
          x: 12.3456,
          y: -45.6789,
        },
        {
          id: "00000000-0000-4000-8000-000000000002",
          slug: "album-b",
          title: "Album B",
          status: "listen_to",
          coverPath: null,
          coverUrl: "https://cdn.example/b.jpg",
          x: 99.91,
          y: 0.04,
        },
      ],
      edges: [
        {
          source: "00000000-0000-4000-8000-000000000001",
          target: "00000000-0000-4000-8000-000000000002",
          similarity: 0.72999,
          scores: { hybrid: 0.72999, metadata: 0.5, effnet: 0.8, clap: 0.6 },
        },
      ],
      modelCoverage: { metadata: 2, effnet: 2, clap: 2 },
    };

    const compact = compactAlbumGraph(graph);
    expect(compact.nodes[0]).toMatchObject({ coverPath: "a.jpg", coverUrl: null, x: 12.3, y: -45.7 });
    expect(compact.nodes[1]).toMatchObject({ coverPath: null, coverUrl: "https://cdn.example/b.jpg", x: 99.9, y: 0 });
    expect(compact.edges).toHaveLength(1);
    expect(compact.edges[0][0]).toBe(0);
    expect(compact.edges[0][1]).toBe(1);
    expect(compact.edges[0][2]).toBeLessThan(0.73);
    expect(compact.edges[0][2]).toBe(0.7299);
  });
});
