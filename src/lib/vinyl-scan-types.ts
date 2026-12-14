import type { DiscogsSearchCandidate } from "@/lib/enrichment/discogs";
import type { VinylVisionExtraction } from "@/lib/enrichment/vinyl-vision";
import type { ExistingCatalogMatch } from "@/lib/vinyl";

export type VinylScanCandidate = DiscogsSearchCandidate & {
  existingMatch: ExistingCatalogMatch | null;
};

export type VinylScanStatus = "identifying" | "ready" | "error";

export type VinylScanState = {
  status: VinylScanStatus;
  photoPaths: string[];
  extracted: VinylVisionExtraction | null;
  candidates: VinylScanCandidate[];
  error: string | null;
  createdAt: string;
};

export function parseVinylScanState(providerMeta: Record<string, unknown> | null | undefined): VinylScanState | null {
  if (!providerMeta || typeof providerMeta !== "object") return null;
  const raw = providerMeta.vinylScan;
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const status = obj.status === "identifying" || obj.status === "ready" || obj.status === "error"
    ? obj.status
    : null;
  if (!status) return null;
  const photoPaths = Array.isArray(obj.photoPaths)
    ? obj.photoPaths.filter((p): p is string => typeof p === "string" && p.length > 0)
    : [];
  const candidates = Array.isArray(obj.candidates)
    ? (obj.candidates as VinylScanCandidate[])
    : [];
  const extracted = obj.extracted && typeof obj.extracted === "object"
    ? (obj.extracted as VinylVisionExtraction)
    : null;
  return {
    status,
    photoPaths,
    extracted,
    candidates,
    error: typeof obj.error === "string" ? obj.error : null,
    createdAt: typeof obj.createdAt === "string" ? obj.createdAt : "",
  };
}

export function parseVinylPhotos(providerMeta: Record<string, unknown> | null | undefined): string[] {
  if (!providerMeta || typeof providerMeta !== "object") return [];
  const stored = Array.isArray(providerMeta.vinylPhotos)
    ? providerMeta.vinylPhotos.filter((p): p is string => typeof p === "string" && p.length > 0)
    : [];
  const fromScan = parseVinylScanState(providerMeta)?.photoPaths ?? [];
  return [...new Set([...stored, ...fromScan])];
}
