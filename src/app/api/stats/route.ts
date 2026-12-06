import { getStats, statsYearInput } from "@/lib/stats";

export async function GET(request: Request) {
  const year = statsYearInput.safeParse(new URL(request.url).searchParams.get("year") ?? undefined);
  if (!year.success) return Response.json({ error: "Year must be all or a four-digit year." }, { status: 400 });
  return Response.json(await getStats(year.data));
}
