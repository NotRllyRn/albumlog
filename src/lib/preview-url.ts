import { httpsUrl } from "@/lib/enrichment/provider-utils";

export const previewFilename = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.webm$/i;
const prefix = "/api/previews/";

export function isLocalPreviewUrl(value: unknown): value is string {
  return typeof value === "string" && value.startsWith(prefix) && previewFilename.test(value.slice(prefix.length));
}

export function playablePreviewUrl(value: unknown) {
  return isLocalPreviewUrl(value) ? value : httpsUrl(value) ?? null;
}
