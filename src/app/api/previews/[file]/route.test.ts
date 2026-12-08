import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GET } from "./route";

const filename = "34834581-2aaa-4a3f-af5e-02ed8f94dad4.webm";
const content = "0123456789";

function request(file = filename, range?: string, method = "GET") {
  return GET(new Request("https://albumlog.test/api/previews/" + filename, {
    method, headers: range === undefined ? {} : { range },
  }), { params: Promise.resolve({ file }) });
}

describe("GET /api/previews/[file]", () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "albumlog-previews-"));
    vi.stubEnv("PREVIEWS_DIR", directory);
    await writeFile(join(directory, filename), content);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  });

  it("serves an immutable Opus preview with byte ranges enabled", async () => {
    const response = await request();
    expect(response.status).toBe(200);
    expect(Object.fromEntries(response.headers)).toMatchObject({
      "content-type": "audio/webm; codecs=opus", "content-length": "10", "accept-ranges": "bytes",
      "cache-control": "public, max-age=31536000, immutable", "x-content-type-options": "nosniff",
    });
    expect(await response.text()).toBe(content);
  });

  it("returns the full response headers without a body for HEAD", async () => {
    const response = await request(filename, "bytes=0-1", "HEAD");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-length")).toBe("10");
    expect(response.body).toBeNull();
  });

  it.each([
    ["bytes=2-4", "234", "bytes 2-4/10"], ["bytes=8-", "89", "bytes 8-9/10"],
    ["bytes=-3", "789", "bytes 7-9/10"], ["bytes=7-99", "789", "bytes 7-9/10"],
  ])("serves %s as a 206", async (range, body, contentRange) => {
    const response = await request(filename, range);
    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe(contentRange);
    expect(response.headers.get("content-length")).toBe(String(body.length));
    expect(await response.text()).toBe(body);
  });

  it.each(["bytes=4-2", "bytes=10-", "bytes=-0", "bytes=-", "bytes=0-1,4-5", "time=0-1"])(
    "rejects %s with the file size", async (range) => {
      const response = await request(filename, range);
      expect(response.status).toBe(416);
      expect(response.headers.get("content-range")).toBe("bytes */10");
    },
  );

  it("rejects traversal, malformed paths, missing files, symlinks and directories", async () => {
    const symlinkName = "00000000-0000-0000-0000-000000000001.webm";
    const directoryName = "00000000-0000-0000-0000-000000000002.webm";
    await symlink(filename, join(directory, symlinkName));
    await mkdir(join(directory, directoryName));
    for (const name of [`../${filename}`, `%2e%2e%2f${filename}`, "preview.mp3", filename + "?range=0",
      "00000000-0000-0000-0000-000000000003.webm", symlinkName, directoryName]) {
      expect((await request(name)).status).toBe(404);
    }
  });
});
