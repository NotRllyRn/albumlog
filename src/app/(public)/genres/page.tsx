import type { Metadata } from "next";
import { connection } from "next/server";

import { GenresIndex } from "@/components/public/genres-index";
import { toJson } from "@/components/public/types";
import { getPublicGenresAtlas } from "@/lib/public-discovery";

export const metadata: Metadata = { title: "Genres" };

export default async function GenresPage({
  searchParams,
}: {
  searchParams: Promise<{ genre?: string }>;
}) {
  await connection();
  const [atlas, params] = await Promise.all([getPublicGenresAtlas(), searchParams]);
  return <GenresIndex atlas={toJson(atlas)} initialSlug={params.genre ?? null} />;
}
