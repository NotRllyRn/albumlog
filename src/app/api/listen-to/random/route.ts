import { getRandomListenTo, popularityFocusInput } from "@/lib/public-discovery";

export async function GET(request: Request) {
  const focus = popularityFocusInput.safeParse(new URL(request.url).searchParams.get("popularityFocus") ?? undefined);
  if (!focus.success) return Response.json({ error: "Popularity focus must be between 0 and 100." }, { status: 400 });
  return Response.json(await getRandomListenTo(focus.data), { headers: { "Cache-Control": "no-store" } });
}
