import type { Metadata } from "next";
import { connection } from "next/server";

import { ArtistsIndex } from "@/components/public/artists-index";
import { toJson } from "@/components/public/types";
import { getPublicArtistsBrowse } from "@/lib/public-discovery";

export const metadata: Metadata = { title: "Artists" };

export default async function ArtistsPage({
  searchParams,
}: {
  searchParams: Promise<{ artist?: string; genre?: string; view?: string }>;
}) {
  await connection();
  const [browse, params] = await Promise.all([getPublicArtistsBrowse(), searchParams]);
  const initialView = params.view === "map" || params.view === "list" ? params.view : "wall";
  return (
    <ArtistsIndex
      browse={toJson(browse)}
      initialSlug={params.artist ?? null}
      initialGenre={params.genre ?? null}
      initialView={initialView}
    />
  );
}
