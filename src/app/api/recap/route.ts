import { isoTimestamp } from "@/lib/iso-timestamp";
import { getRecap } from "@/lib/stats";

export async function GET(request: Request) {
  const since = isoTimestamp.optional().safeParse(new URL(request.url).searchParams.get("since") ?? undefined);
  if (!since.success) return Response.json({ error: "Since must be an ISO timestamp with a timezone." }, { status: 400 });
  return Response.json(await getRecap(since.data ?? null), { headers: { "Cache-Control": "no-store" } });
}
