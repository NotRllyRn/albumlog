import { getLists } from "@/lib/lists-posts";

export async function GET() {
  return Response.json({ lists: await getLists(true) });
}
