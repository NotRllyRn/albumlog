import type { Metadata } from "next";
import { connection } from "next/server";

import { StatsView } from "@/components/public/stats-view";
import { toJson } from "@/components/public/types";
import { getStats } from "@/lib/stats";

export const metadata: Metadata = { title: "Stats" };

export default async function StatsPage() {
  await connection();
  return <StatsView initial={toJson(await getStats("all"))} />;
}
