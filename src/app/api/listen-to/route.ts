import { getListenTo, getListenToPage } from "@/lib/public-discovery";

export async function GET(request?: Request) {
  const params = request ? new URL(request.url).searchParams : null;
  if (params && (params.has("page") || params.has("limit"))) {
    const page = Number(params.get("page") ?? 1);
    const limit = Number(params.get("limit") ?? 48);
    if (!Number.isFinite(page) || !Number.isFinite(limit) || page < 1 || limit < 1) {
      return Response.json({ error: "Invalid page or limit." }, { status: 400 });
    }
    return Response.json(await getListenToPage(page, limit));
  }
  return Response.json({ albums: await getListenTo() });
}
