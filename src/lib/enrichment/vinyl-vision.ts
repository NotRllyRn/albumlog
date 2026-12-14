import sharp from "sharp";
import { z } from "zod";

import { normalizeArtistName, normalizeBaseAlbumTitle } from "@/lib/album-identity";
import { searchVinylReleases, type DiscogsSearchCandidate } from "@/lib/enrichment/discogs";

export const defaultVinylVisionModel = "gemini-2.5-flash";

const visionExtractionSchema = z.object({
  artist: z.string().trim().max(255).nullable().optional().transform((v) => v || null),
  title: z.string().trim().max(500).nullable().optional().transform((v) => v || null),
  barcode: z.string().trim().max(64).nullable().optional().transform((v) => v || null),
  catno: z.string().trim().max(64).nullable().optional().transform((v) => v || null),
  label: z.string().trim().max(255).nullable().optional().transform((v) => v || null),
  year: z.union([z.number(), z.string()]).nullable().optional().transform((v) => {
    if (v == null || v === "") return null;
    const n = typeof v === "number" ? v : Number(String(v).slice(0, 4));
    return Number.isInteger(n) && n >= 1900 && n <= 2100 ? n : null;
  }),
  trackTitles: z.array(z.string().trim().min(1).max(300)).max(60).optional().default([]),
});

export type VinylVisionExtraction = z.infer<typeof visionExtractionSchema>;

export function getVinylVisionConfig() {
  const baseUrl = process.env.VINYL_VISION_BASE_URL?.trim() || "";
  const apiKey = process.env.VINYL_VISION_API_KEY?.trim() || "";
  const model = process.env.VINYL_VISION_MODEL?.trim() || defaultVinylVisionModel;
  const reasoningEffort = process.env.VINYL_VISION_REASONING_EFFORT?.trim() || "";
  return {
    baseUrl,
    apiKey,
    model,
    reasoningEffort: reasoningEffort || null,
    configured: Boolean(baseUrl && apiKey),
  };
}

export function buildChatCompletionsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (trimmed.endsWith("/chat/completions")) return trimmed;
  if (trimmed.endsWith("/v1")) return `${trimmed}/chat/completions`;
  return `${trimmed}/v1/chat/completions`;
}

export async function prepareVinylImages(buffers: ReadonlyArray<Buffer>): Promise<string[]> {
  if (!buffers.length || buffers.length > 4) {
    throw new Error("Provide between 1 and 4 vinyl sleeve photos.");
  }
  const results: string[] = [];
  for (const buffer of buffers) {
    const jpeg = await sharp(buffer)
      .rotate()
      .resize({ width: 1024, height: 1024, fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 82 })
      .toBuffer();
    results.push(`data:image/jpeg;base64,${jpeg.toString("base64")}`);
  }
  return results;
}

export function parseVisionJsonResponse(rawContent: string): VinylVisionExtraction {
  const trimmed = rawContent.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const firstBrace = candidate.indexOf("{");
  const lastBrace = candidate.lastIndexOf("}");
  const jsonText = firstBrace >= 0 && lastBrace > firstBrace
    ? candidate.slice(firstBrace, lastBrace + 1)
    : candidate;
  const parsed = JSON.parse(jsonText);
  return visionExtractionSchema.parse(parsed);
}

const extractionPrompt = [
  "You identify vinyl records from photos of the front sleeve, back sleeve, spine, or center label.",
  "Extract the pressing details accurately. Do not guess values that are not visible or clearly identifiable from the cover art.",
  "Return ONLY a JSON object with these keys:",
  '{',
  '  "artist": string | null,',
  '  "title": string | null,',
  '  "barcode": string | null, // digits only if barcode/UPC/EAN is visible',
  '  "catno": string | null, // catalog number on spine, back, or label',
  '  "label": string | null, // record label name',
  '  "year": number | null, // 4-digit year printed on sleeve/label',
  '  "trackTitles": string[] // visible track names on back sleeve or label, without side numbers',
  '}',
].join("\n");

export async function identifyVinylFromImages(
  buffers: ReadonlyArray<Buffer>,
  fetchImpl: typeof fetch = fetch,
): Promise<VinylVisionExtraction> {
  const config = getVinylVisionConfig();
  if (!config.configured) {
    throw new Error("Vinyl sleeve vision is not configured. Set VINYL_VISION_BASE_URL and VINYL_VISION_API_KEY.");
  }

  const dataUrls = await prepareVinylImages(buffers);
  const endpoint = buildChatCompletionsUrl(config.baseUrl);
  const response = await fetchImpl(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.apiKey}`,
    },
    body: JSON.stringify({
      model: config.model,
      ...(config.reasoningEffort ? { reasoning_effort: config.reasoningEffort } : { temperature: 0.1 }),
      response_format: { type: "json_object" },
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: extractionPrompt },
            ...dataUrls.map((url) => ({ type: "image_url", image_url: { url } })),
          ],
        },
      ],
    }),
    cache: "no-store",
    signal: AbortSignal.timeout(60_000),
  });

  if (!response.ok) {
    throw new Error(`Vision endpoint returned HTTP ${response.status}.`);
  }

  const payload = await response.json() as {
    choices?: Array<{ message?: { content?: string | Array<{ type?: string; text?: string }> } }>;
  };
  const messageContent = payload?.choices?.[0]?.message?.content;
  const text = typeof messageContent === "string"
    ? messageContent
    : Array.isArray(messageContent)
      ? messageContent.map((part) => (typeof part?.text === "string" ? part.text : "")).join("\n")
      : "";
  if (!text.trim()) {
    throw new Error("Vision endpoint returned an empty response.");
  }
  return parseVisionJsonResponse(text);
}

function normalizeCode(value: string | null | undefined): string {
  return (value ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function scoreVinylCandidate(
  candidate: DiscogsSearchCandidate,
  extracted: VinylVisionExtraction,
  matchedBy: Set<"barcode" | "catno" | "artist_title" | "query">,
): number {
  let score = 0;
  if (matchedBy.has("barcode")) score += 100;
  if (matchedBy.has("catno")) score += 60;
  if (matchedBy.has("artist_title")) score += 30;
  if (matchedBy.has("query")) score += 10;

  if (extracted.catno && candidate.catno && normalizeCode(extracted.catno) === normalizeCode(candidate.catno)) {
    score += 35;
  }
  if (extracted.artist && candidate.artist && normalizeArtistName(extracted.artist) === normalizeArtistName(candidate.artist)) {
    score += 20;
  }
  if (extracted.title && candidate.title && normalizeBaseAlbumTitle(extracted.title) === normalizeBaseAlbumTitle(candidate.title)) {
    score += 20;
  }
  if (extracted.label && candidate.label && candidate.label.toLowerCase().includes(extracted.label.toLowerCase())) {
    score += 10;
  }
  if (extracted.year && candidate.year) {
    const diff = Math.abs(extracted.year - candidate.year);
    if (diff === 0) score += 12;
    else if (diff <= 1) score += 6;
  }
  if (candidate.format.some((f) => f.toLowerCase().includes("vinyl") || f.toLowerCase() === "lp")) {
    score += 5;
  }
  return score;
}

export async function findVinylCandidatesForExtraction(
  extracted: VinylVisionExtraction,
  searchFn: typeof searchVinylReleases = searchVinylReleases,
): Promise<DiscogsSearchCandidate[]> {
  const byId = new Map<string, { candidate: DiscogsSearchCandidate; sources: Set<"barcode" | "catno" | "artist_title" | "query"> }>();
  const add = (items: DiscogsSearchCandidate[], source: "barcode" | "catno" | "artist_title" | "query") => {
    for (const candidate of items) {
      const existing = byId.get(candidate.discogsId);
      if (existing) existing.sources.add(source);
      else byId.set(candidate.discogsId, { candidate, sources: new Set([source]) });
    }
  };

  const barcode = extracted.barcode?.replace(/\D+/g, "");
  if (barcode && barcode.length >= 8) {
    try {
      add(await searchFn({ barcode, vinylOnly: true, perPage: 6 }), "barcode");
    } catch { /* fall through to broader searches */ }
  }

  if (extracted.catno) {
    try {
      add(await searchFn({
        catno: extracted.catno,
        artist: extracted.artist ?? undefined,
        vinylOnly: true,
        perPage: 6,
      }), "catno");
    } catch { /* fall through */ }
  }

  if (extracted.artist || extracted.title) {
    try {
      add(await searchFn({
        artist: extracted.artist ?? undefined,
        title: extracted.title ?? undefined,
        vinylOnly: true,
        perPage: 8,
      }), "artist_title");
    } catch { /* fall through */ }
  }

  if (byId.size === 0 && (extracted.artist || extracted.title || extracted.catno)) {
    const fallbackQuery = [extracted.artist, extracted.title, extracted.catno].filter(Boolean).join(" ");
    if (fallbackQuery) {
      try {
        add(await searchFn({ query: fallbackQuery, vinylOnly: false, perPage: 8 }), "query");
      } catch { /* ignore */ }
    }
  }

  return [...byId.values()]
    .sort((a, b) => scoreVinylCandidate(b.candidate, extracted, b.sources) - scoreVinylCandidate(a.candidate, extracted, a.sources))
    .slice(0, 8)
    .map(({ candidate }) => candidate);
}
