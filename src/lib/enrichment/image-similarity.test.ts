import sharp from "sharp";
import { describe, expect, it } from "vitest";

import { isHigherResSameImage } from "./image-similarity";

async function makePortrait(width: number, height: number, palette: [number, number, number], accent: [number, number, number]) {
  const data = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 3;
      const inCircle = ((x - width / 2) / (width * 0.3)) ** 2 + ((y - height * 0.42) / (height * 0.32)) ** 2 < 1;
      const src = inCircle ? accent : palette;
      data[idx] = src[0];
      data[idx + 1] = src[1];
      data[idx + 2] = src[2];
    }
  }
  return sharp(data, { raw: { width, height, channels: 3 } }).jpeg({ quality: 88 }).toBuffer();
}

describe("isHigherResSameImage", () => {
  it("approves a higher-resolution version of the same photo even when the original is blurry", async () => {
    const hd = await makePortrait(640, 640, [24, 24, 28], [210, 175, 145]);
    const blurryLowRes = await sharp(hd).resize(160, 160).blur(1.2).jpeg({ quality: 65 }).toBuffer();
    expect(await isHigherResSameImage(blurryLowRes, hd)).toBe(true);
  });

  it("rejects a completely different photo even if higher resolution", async () => {
    const cur = await makePortrait(160, 160, [30, 22, 18], [220, 60, 40]);
    const diff = await makePortrait(640, 640, [145, 145, 145], [50, 50, 50]);
    expect(await isHigherResSameImage(cur, diff)).toBe(false);
  });

  it("rejects same-resolution or lower-resolution replacements", async () => {
    const a = await makePortrait(640, 640, [24, 24, 28], [210, 175, 145]);
    const b = await makePortrait(160, 160, [24, 24, 28], [210, 175, 145]);
    expect(await isHigherResSameImage(a, a)).toBe(false);
    expect(await isHigherResSameImage(a, b)).toBe(false);
  });

  it("rejects a cropped aspect-ratio change", async () => {
    const square = await makePortrait(160, 160, [24, 24, 28], [210, 175, 145]);
    const wide = await makePortrait(640, 400, [24, 24, 28], [210, 175, 145]);
    expect(await isHigherResSameImage(square, wide)).toBe(false);
  });
});
