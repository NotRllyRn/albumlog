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

export function mediaUrl(path: string | null | undefined) {
  return path && isMediaPath(path) ? `/api/media/${path}` : null;
}
