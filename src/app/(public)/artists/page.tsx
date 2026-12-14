import type { Metadata } from "next";
import { connection } from "next/server";

import { ArtistsIndex } from "@/components/public/artists-index";
import { toJson } from "@/components/public/types";
import { getPublicArtistsAtlas } from "@/lib/public-discovery";

export const metadata: Metadata = { title: "Artists" };

export default async function ArtistsPage({
  searchParams,
}: {
  searchParams: Promise<{ artist?: string; genre?: string }>;
}) {
  await connection();
  const [atlas, params] = await Promise.all([getPublicArtistsAtlas(), searchParams]);
  return (
    <ArtistsIndex
      atlas={toJson(atlas)}
      initialSlug={params.artist ?? null}
      initialGenre={params.genre ?? null}
    />
  );
}
