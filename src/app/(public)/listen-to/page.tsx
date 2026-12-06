import type { Metadata } from "next";
import { connection } from "next/server";

import { ListenToQueue } from "@/components/public/listen-to-queue";
import { toJson } from "@/components/public/types";
import { getListenToPage } from "@/lib/public-discovery";

export const metadata: Metadata = { title: "Listen-to" };

export default async function ListenToPage() {
  await connection();
  const initial = toJson(await getListenToPage(1, 48));
  return <ListenToQueue initialAlbums={initial.albums} total={initial.total} />;
}
