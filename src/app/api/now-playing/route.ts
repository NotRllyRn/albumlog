import { getNowPlaying } from "@/lib/stats";

export async function GET() {
  return Response.json(await getNowPlaying(), { headers: { "Cache-Control": "no-store" } });
}
