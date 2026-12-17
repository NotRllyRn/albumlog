const imageTypes = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
} as const;

export function mediaType(path: string) {
  const extension = path.match(/\.[a-z]+$/i)?.[0].toLowerCase() ?? "";
  return Object.hasOwn(imageTypes, extension) ? imageTypes[extension as keyof typeof imageTypes] : null;
}

export function isMediaPath(path: string) {
  return path.length <= 255 && /^[a-z0-9]/i.test(path) && !/[^a-z0-9._-]/i.test(path) &&
    mediaType(path) !== null;
}

export const THUMBNAIL_WIDTHS = [96, 192, 320, 480] as const;
export type ThumbnailWidth = (typeof THUMBNAIL_WIDTHS)[number];

export function parseThumbnailWidth(raw: string | null): ThumbnailWidth | null {
  if (!raw) return null;
  const parsed = Number(raw);
  return (THUMBNAIL_WIDTHS as readonly number[]).includes(parsed) ? (parsed as ThumbnailWidth) : null;
}

export function mediaUrl(path: string | null | undefined, width?: ThumbnailWidth) {
  if (!path || !isMediaPath(path)) return null;
  return width ? `/api/media/${path}?w=${width}` : `/api/media/${path}`;
}
