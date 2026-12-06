import { getListenTo } from "@/lib/public-discovery";

export async function GET() {
  return Response.json({ albums: await getListenTo() });
}
