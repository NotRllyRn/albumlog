import type { Metadata } from "next";
import { connection } from "next/server";

import { ArtistsIndex } from "@/components/public/artists-index";
import { toJson } from "@/components/public/types";
import { getPublicArtists } from "@/lib/public-discovery";

export const metadata: Metadata = { title: "Artists" };

export default async function ArtistsPage() {
  await connection();
  return <ArtistsIndex artists={toJson(await getPublicArtists())} />;
}
