"use client";

import { Disc3 } from "lucide-react";
import Link from "next/link";
import { useSyncExternalStore } from "react";

import { NowPlayingHero, type LastSpun } from "@/components/public/now-playing";
import { replayRecapEvent } from "@/components/public/recap-model";
import { BarChart, fillMonths, PeakKey, type Bar } from "@/components/public/stats-charts";
import type { HomeHeroStatsData } from "@/components/public/types";

const monthShort = new Intl.DateTimeFormat("en", { month: "short", timeZone: "UTC" });
const monthLong = new Intl.DateTimeFormat("en", { month: "long", year: "numeric", timeZone: "UTC" });
const integer = new Intl.NumberFormat("en");

export const filterMonthEvent = "albumlog:filter-month";

function monthBounds(monthKey: string) {
  const [y, m] = monthKey.split("-").map(Number);
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return {
    from: `${monthKey}-01`,
    to: `${monthKey}-${String(lastDay).padStart(2, "0")}`,
  };
}

/** The trailing 12 calendar months (UTC), ending this month, with empty months kept as zero bars. */
function lastTwelveMonths(rows: HomeHeroStatsData["monthlyCadence"], now = new Date()): Bar[] {
  const end = now.toISOString().slice(0, 7);
  return fillMonths(rows, end, end).map(({ month, albums }) => {
    const date = new Date(`${month}-01T00:00:00Z`);
    return {
      key: month, value: albums, label: monthLong.format(date),
      detail: albums === 0 ? "Quiet month" : "Click to filter crate",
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
  return useSyncExternalStore(subscribePhone, () => (window.matchMedia(phoneQuery).matches ? 92 : 148), () => 148);
}

export function HomeHero({ stats }: { stats: HomeHeroStatsData }) {
  const lastSpun: LastSpun = stats.lastSpun
    ? { album: stats.lastSpun.album, listenedAt: stats.lastSpun.listenedAt, inProgress: stats.lastSpun.inProgress }
    : null;
  const { summary } = stats;
  const months = lastTwelveMonths(stats.monthlyCadence);
  const chartHeight = useChartHeight();
  const keys = new Set(months.map((bar) => bar.key));
  const yearAlbums = stats.monthlyCadence.reduce((sum, row) => sum + (keys.has(row.month) ? row.albums : 0), 0);
  const figures = [
    { label: "Albums", value: integer.format(summary.totalAlbums) },
    { label: "Hours", value: integer.format(Math.round(summary.totalHours)) },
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
              <span><span className="num">{integer.format(yearAlbums)}</span> {yearAlbums === 1 ? "album" : "albums"} in the last 12 months</span>
              <PeakKey bars={months} />
            </p>
          </div>
          <BarChart
            bars={months}
            label="Albums logged per month, last 12 months"
            unit="albums"
            height={chartHeight}
            onSelectBar={(bar) => {
              if (bar.value <= 0) return;
              const bounds = monthBounds(bar.key);
              window.dispatchEvent(new CustomEvent(filterMonthEvent, { detail: bounds }));
              document.querySelector(".catalog-controls")?.scrollIntoView({ behavior: "smooth", block: "start" });
            }}
          />
          <nav className="hh-links" aria-label="More listening data">
            <Link href="/stats">All stats</Link>
            <Link href="/graph">Similarity graph</Link>
            <button
              type="button"
              className="hh-recap-link"
              onClick={(event) => event.currentTarget.dispatchEvent(new Event(replayRecapEvent, { bubbles: true }))}
            >
              <Disc3 size={13} aria-hidden="true" />
              Listening room
            </button>
          </nav>
        </aside>
      )}
    />
  );
}
