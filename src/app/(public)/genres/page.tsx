import type { Metadata } from "next";
import { connection } from "next/server";

import { GenresIndex } from "@/components/public/genres-index";
import { toJson } from "@/components/public/types";
import { getPublicGenres } from "@/lib/public-discovery";

export const metadata: Metadata = { title: "Genres" };

export default async function GenresPage() {
  await connection();
  return <GenresIndex genres={toJson(await getPublicGenres())} />;
}
