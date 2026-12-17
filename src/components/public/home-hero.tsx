"use client";

import { Disc3 } from "lucide-react";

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

/** Compact desktop strip chart so the record crate dominates the first screen. */
const desktopChartHeight = 84;

export function HomeHero({ stats }: { stats: HomeHeroStatsData }) {
  const lastSpun: LastSpun = stats.lastSpun
    ? { album: stats.lastSpun.album, listenedAt: stats.lastSpun.listenedAt, inProgress: stats.lastSpun.inProgress }
    : null;
  const { summary } = stats;
  const months = lastTwelveMonths(stats.monthlyCadence);
  const recapButton = (
    <button
      type="button"
      className="hh-recap-link"
      onClick={(event) => event.currentTarget.dispatchEvent(new Event(replayRecapEvent, { bubbles: true }))}
    >
      <Disc3 size={12} aria-hidden="true" />
      <span>Recap</span>
    </button>
  );

  return (
    <NowPlayingHero
      lastSpun={lastSpun}
      recapAction={recapButton}
      aside={(
        <aside className="hh-cadence" aria-labelledby="hh-cadence-title">
          <div className="hh-cadence-head">
            <h2 id="hh-cadence-title">Albums / mo</h2>
            <p className="hh-cadence-meta">
              <span className="num">{integer.format(summary.totalAlbums)}</span> albums · <span className="num">{integer.format(Math.round(summary.totalHours))}</span>h
            </p>
            <div className="hh-cadence-right">
              <PeakKey bars={months} />
              {recapButton}
            </div>
          </div>
          <BarChart
            bars={months}
            label="Albums logged per month, last 12 months"
            unit="albums"
            height={desktopChartHeight}
            onSelectBar={(bar) => {
              if (bar.value <= 0) return;
              const bounds = monthBounds(bar.key);
              window.dispatchEvent(new CustomEvent(filterMonthEvent, { detail: bounds }));
              document.querySelector(".catalog-controls")?.scrollIntoView({ behavior: "smooth", block: "start" });
            }}
          />
        </aside>
      )}
    />
  );
}
