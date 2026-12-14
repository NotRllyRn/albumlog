import { NextResponse } from "next/server";

import { getPublicArtistDetail } from "@/lib/public-discovery";

export async function GET(_request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  if (!slug || slug.includes("\0")) return NextResponse.json({ error: "Artist not found" }, { status: 404 });
  const detail = await getPublicArtistDetail(slug);
  if (!detail) return NextResponse.json({ error: "Artist not found" }, { status: 404 });
  return NextResponse.json(detail);
}
