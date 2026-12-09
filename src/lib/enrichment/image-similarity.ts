import sharp from "sharp";

const maxAspectRatioDiff = 0.08;
const tightRgbMae = 6;
const looseRgbMae = 14;
const maxDHashDistance = 6;

async function fingerprint(bytes: Buffer) {
  const image = sharp(bytes);
  const meta = await image.metadata();
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  if (width <= 0 || height <= 0) return null;

  const [grey, rgb] = await Promise.all([
    sharp(bytes).resize(9, 8, { fit: "fill" }).greyscale().raw().toBuffer(),
    sharp(bytes).resize(32, 32, { fit: "fill" }).blur(0.5).removeAlpha().toColorspace("srgb").raw().toBuffer(),
  ]);

  let bits = 0n;
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      bits = (bits << 1n) | (grey[y * 9 + x] > grey[y * 9 + x + 1] ? 1n : 0n);
    }
  }

  return { width, height, pixels: width * height, bits, rgb };
}

function hammingDistance(a: bigint, b: bigint) {
  let diff = a ^ b;
  let count = 0;
  while (diff > 0n) {
    count += Number(diff & 1n);
    diff >>= 1n;
  }
  return count;
}

function rgbMeanAbsDiff(a: Buffer, b: Buffer) {
  const length = Math.min(a.length, b.length);
  if (!length) return Infinity;
  let sum = 0;
  for (let i = 0; i < length; i++) sum += Math.abs(a[i] - b[i]);
  return sum / length;
}

/**
 * Returns true when `candidate` is strictly higher resolution than `current`,
 * keeps the same framing/aspect ratio, and is perceptually the same photo.
 */
export async function isHigherResSameImage(current: Buffer, candidate: Buffer): Promise<boolean> {
  try {
    const [cur, next] = await Promise.all([fingerprint(current), fingerprint(candidate)]);
    if (!cur || !next) return false;
    if (next.pixels <= cur.pixels) return false;
    if (Math.min(next.width, next.height) < Math.min(cur.width, cur.height)) return false;

    const aspectDiff = Math.abs(cur.width / cur.height - next.width / next.height);
    if (aspectDiff > maxAspectRatioDiff) return false;

    const mae = rgbMeanAbsDiff(cur.rgb, next.rgb);
    if (mae <= tightRgbMae) return true;
    if (mae > looseRgbMae) return false;

    return hammingDistance(cur.bits, next.bits) <= maxDHashDistance;
  } catch {
    return false;
  }
}
