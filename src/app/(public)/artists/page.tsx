import type { Metadata } from "next";
import { connection } from "next/server";

import { ArtistsIndex } from "@/components/public/artists-index";
import { toJson } from "@/components/public/types";
import { getPublicArtistsBrowse, getPublicArtistsMap } from "@/lib/public-discovery";

export const metadata: Metadata = { title: "Artists" };

export default async function ArtistsPage({
  searchParams,
}: {
  searchParams: Promise<{ artist?: string; genre?: string; view?: string }>;
}) {
  await connection();
  const params = await searchParams;
  const initialView = params.view === "wall" || params.view === "list" ? params.view : "map";
  const [browse, initialMap] = await Promise.all([
    getPublicArtistsBrowse(),
    initialView === "map" ? getPublicArtistsMap() : Promise.resolve(null),
  ]);
  return (
    <ArtistsIndex
      browse={toJson(browse)}
      initialMap={initialMap ? toJson(initialMap) : null}
      initialSlug={params.artist ?? null}
      initialGenre={params.genre ?? null}
      initialView={initialView}
    />
  );
}
