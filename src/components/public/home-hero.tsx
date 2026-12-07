"use client";

import Link from "next/link";
import { useSyncExternalStore } from "react";

import { NowPlayingHero, type LastSpun } from "@/components/public/now-playing";
import { BarChart, fillMonths, PeakKey, type Bar } from "@/components/public/stats-charts";
import type { StatsData } from "@/components/public/types";

const monthShort = new Intl.DateTimeFormat("en", { month: "short", timeZone: "UTC" });
const monthLong = new Intl.DateTimeFormat("en", { month: "long", year: "numeric", timeZone: "UTC" });
const integer = new Intl.NumberFormat("en");

/** The trailing 12 calendar months (UTC), ending this month, with empty months kept as zero bars. */
function lastTwelveMonths(rows: StatsData["monthlyCadence"], now = new Date()): Bar[] {
  const end = now.toISOString().slice(0, 7);
  return fillMonths(rows, end, end).map(({ month, albums, listens }) => {
    const date = new Date(`${month}-01T00:00:00Z`);
    return {
      key: month, value: albums, label: monthLong.format(date),
      detail: `${integer.format(listens)} ${listens === 1 ? "listen" : "listens"}`,
      tick: date.getUTCMonth() % 3 === 0 ? monthShort.format(date) : "",
    };
  });
}

const phoneQuery = "(max-width: 639px)";
function subscribePhone(onChange: () => void) {
  const media = window.matchMedia(phoneQuery);
  media.addEventListener("change", onChange);
  return () => media.removeEventListener("change", onChange);
}
/** Phones get a short strip chart so the crate still peeks above the fold. */
function useChartHeight() {
  return useSyncExternalStore(subscribePhone, () => (window.matchMedia(phoneQuery).matches ? 92 : 150), () => 150);
}

export function HomeHero({ stats }: { stats: StatsData }) {
  const latest = stats.recentEvents[0];
  const lastSpun: LastSpun = stats.lastSpun
    ?? (latest?.album ? { album: latest.album, listenedAt: latest.listenedAt, inProgress: false } : null);
  const { summary } = stats;
  const months = lastTwelveMonths(stats.monthlyCadence);
  const chartHeight = useChartHeight();
  const keys = new Set(months.map((bar) => bar.key));
  const yearListens = stats.monthlyCadence.reduce((sum, row) => sum + (keys.has(row.month) ? row.listens : 0), 0);
  const figures = [
    { label: "Albums", value: integer.format(summary.totalAlbums) },
    { label: "Listens", value: integer.format(summary.totalListens) },
    { label: "Hours", value: integer.format(Math.round(summary.totalHours)) },
    { label: "Avg score", value: summary.avgRating == null ? "–" : String(Math.round(summary.avgRating)) },
  ];

  return (
    <NowPlayingHero
      lastSpun={lastSpun}
      stats={(
        <dl className="hh-figures" aria-label="All-time totals">
          {figures.map((figure) => (
            <div key={figure.label}>
              <dt>{figure.label}</dt>
              <dd className="num">{figure.value}</dd>
            </div>
          ))}
        </dl>
      )}
      aside={(
        <aside className="hh-cadence" aria-labelledby="hh-cadence-title">
          <div className="hh-cadence-head">
            <h2 id="hh-cadence-title">Albums per month</h2>
            <p>
              <span><span className="num">{integer.format(yearListens)}</span> listens in the last 12 months</span>
              <PeakKey bars={months} />
            </p>
          </div>
          <BarChart bars={months} label="Albums listened per month, last 12 months" unit="albums" height={chartHeight} />
          <nav className="hh-links" aria-label="More listening data">
            <Link href="/stats">All stats</Link>
            <Link href="/graph">Similarity graph</Link>
          </nav>
        </aside>
      )}
    />
  );
}
