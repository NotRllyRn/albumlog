"use client";

import { Play } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState, type CSSProperties } from "react";

import { artistHref } from "@/components/public/artists-index";
import { artistLine, CoverArt } from "@/components/public/cover-art";
import { genreHref, tone } from "@/components/public/genres-index";
import { NowPlayingHero, type LastSpun } from "@/components/public/now-playing";
import { BarChart, type Bar } from "@/components/public/stats-charts";
import type { StatsData } from "@/components/public/types";
import { replayRecapEvent } from "@/components/public/visitor-recap";

type Year = "all" | `${number}`;

const monthShort = new Intl.DateTimeFormat("en", { month: "short", timeZone: "UTC" });
const monthLong = new Intl.DateTimeFormat("en", { month: "long", year: "numeric", timeZone: "UTC" });
const dayFormat = new Intl.DateTimeFormat("en", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const integer = new Intl.NumberFormat("en");

const plural = (count: number, word: string) => `${integer.format(count)} ${word}${count === 1 ? "" : "s"}`;

function monthBars(rows: StatsData["monthlyCadence"], year: Year): Bar[] {
  return rows.map(({ month, albums, listens }, index) => {
    const date = new Date(`${month}-01T00:00:00Z`);
    const short = monthShort.format(date);
    const isJan = month.endsWith("-01");
    return {
      key: month, value: albums, label: monthLong.format(date), detail: plural(listens, "listen"),
      // All-time spans many months, so label years at January (or the first bar) instead of every month.
      tick: year === "all" ? (index === 0 || isJan ? `’${month.slice(2, 4)}` : "") : short.slice(0, 3),
    };
  });
}

function ratingBars(rows: StatsData["ratingDistribution"]): Bar[] {
  const counts = Array.from({ length: 10 }, () => 0);
  for (const { rating, albumCount } of rows) {
    if (rating !== null) counts[Math.min(9, Math.floor(rating / 10))] += albumCount;
  }
  return counts.map((value, index) => {
    const low = index * 10;
    const high = index === 9 ? 100 : low + 9;
    const range = `${low}–${high}`;
    return { key: String(low), value, label: `Rated ${range}`, tick: String(low), detail: `Scores ${range}` };
  });
}

function decadeBars(rows: StatsData["releaseDecades"]): Bar[] {
  return rows.map(({ decade, albumCount }) => ({
    key: String(decade), value: albumCount, label: `${decade}s releases`, tick: `${String(decade).slice(2)}s`,
    detail: `released ${decade}–${decade + 9}`,
  }));
}

function Ranked({ items, emptyText }: {
  items: { key: string; href: string; name: string; listens: number; albums: number; color?: string }[]; emptyText: string;
}) {
  if (!items.length) return <p className="st-empty">{emptyText}</p>;
  const max = Math.max(1, ...items.map((item) => item.listens));
  return (
    <ol className="st-ranked">
      {items.map((item, index) => (
        <li key={item.key} style={item.color ? ({ "--tone": item.color } as CSSProperties) : undefined}>
          <Link href={item.href}>
            <span className="st-rank num">{String(index + 1).padStart(2, "0")}</span>
            <span className="st-name">
              <b>{item.name}</b>
              <span className="st-meter" aria-hidden="true"><i style={{ width: `${(item.listens / max) * 100}%` }} /></span>
            </span>
            <span className="st-count num">{plural(item.listens, "listen")}<small>{plural(item.albums, "album")}</small></span>
          </Link>
        </li>
      ))}
    </ol>
  );
}

export function StatsView({ initial }: { initial: StatsData }) {
  const [year, setYear] = useState<Year>("all");
  const cache = useRef(new Map<Year, StatsData>([["all", initial]]));
  const [{ data, dataYear }, setResult] = useState<{ data: StatsData; dataYear: Year }>({ data: initial, dataYear: "all" });
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);

  // The hero's idle line uses the latest spin overall, not the selected year.
  const latest = initial.recentEvents[0];
  const lastSpun: LastSpun = initial.lastSpun
    ?? (latest?.album ? { album: latest.album, listenedAt: latest.listenedAt, inProgress: false } : null);

  useEffect(() => {
    const cached = cache.current.get(year);
    if (cached) return;
    const controller = new AbortController();
    fetch(`/api/stats?year=${encodeURIComponent(year)}`, { signal: controller.signal })
      .then((response) => (response.ok ? response.json() : Promise.reject(new Error(String(response.status)))))
      .then((next: StatsData) => {
        if (controller.signal.aborted) return;
        cache.current.set(year, next);
        setResult({ data: next, dataYear: year });
        setFailed(false);
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setFailed(true);
          setYear(dataYear);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [year, dataYear]);

  const choose = (next: Year) => {
    if (next === year) return;
    const cached = cache.current.get(next);
    setYear(next);
    setFailed(false);
    setLoading(!cached);
    if (cached) setResult({ data: cached, dataYear: next });
  };

  const { summary } = data;
  const topGenre = data.topGenres[0];
  const peakDecade = data.releaseDecades.reduce<StatsData["releaseDecades"][number] | null>(
    (best, row) => (!best || row.albumCount > best.albumCount ? row : best), null);
  const kpis = [
    { label: "Listens", value: integer.format(summary.totalListens), note: `${integer.format(Math.round(summary.totalHours))} hours` },
    { label: "Albums", value: integer.format(summary.totalAlbums), note: "unique records" },
    { label: "Avg rating", value: summary.avgRating == null ? "–" : summary.avgRating.toFixed(1), note: "out of 100" },
    { label: "Favorites", value: integer.format(summary.favoritesCount), note: "hearted records" },
    { label: "Top genre", value: topGenre?.name ?? "–", note: topGenre ? plural(topGenre.listenCount, "listen") : "no genres yet", text: true },
    { label: "Peak decade", value: peakDecade ? `${peakDecade.decade}s` : "–", note: peakDecade ? plural(peakDecade.albumCount, "album") : "no years yet" },
  ];
  const years: Year[] = ["all", ...initial.availableYears.map((value) => String(value) as Year)];
  const average = summary.avgRating;
  const monthly = monthBars(data.monthlyCadence, dataYear);
  const ratings = ratingBars(data.ratingDistribution);
  const decades = decadeBars(data.releaseDecades);
  const scope = dataYear === "all" ? "All time" : dataYear;

  return (
    <div className="stats-page">
      <header className="st-head">
        <div>
          <p className="st-eyebrow mono">Stats · updated as I listen</p>
          <h1 className="st-title">What I’ve been <em>playing</em></h1>
        </div>
        <button type="button" className="btn-secondary st-replay" onClick={() => window.dispatchEvent(new Event(replayRecapEvent))}>
          <Play aria-hidden="true" /> Replay recap
        </button>
      </header>

      <NowPlayingHero lastSpun={lastSpun} />

      <section className="st-ledger" aria-labelledby="ledger-title" aria-busy={loading}>
        <div className="st-section-head">
          <div>
            <h2 id="ledger-title" className="st-h2">{scope}, by the numbers</h2>
            <p className="st-lede" role="status">
              {failed ? "Couldn’t load that year. Showing the last view." : loading ? "Loading…" : `${plural(summary.totalAlbums, "album")} logged`}
            </p>
          </div>
          <div className="st-years" role="group" aria-label="Time range">
            {years.map((value) => (
              <button key={value} type="button" className="st-year" aria-pressed={(loading ? year : dataYear) === value} onClick={() => choose(value)}>
                {value === "all" ? "All time" : value}
              </button>
            ))}
          </div>
        </div>

        <dl className="st-kpis" data-loading={loading || undefined}>
          {kpis.map((kpi) => (
            <div key={kpi.label} className="st-kpi">
              <dt className="mono">{kpi.label}</dt>
              <dd className={kpi.text ? "st-kpi-value st-kpi-text" : "st-kpi-value num"} title={kpi.text ? kpi.value : undefined}>{kpi.value}</dd>
              <dd className="st-kpi-note mono">{kpi.note}</dd>
            </div>
          ))}
        </dl>

        <div className="st-grid" data-loading={loading || undefined}>
          <section className="st-card st-span-8" aria-labelledby="cadence-title">
            <div className="st-card-head">
              <h3 id="cadence-title">Albums per month</h3>
              <span className="mono">{dataYear === "all" ? "every month on record" : `Jan–Dec ${dataYear}`}</span>
            </div>
            {monthly.some((bar) => bar.value > 0)
              ? <BarChart bars={monthly} label={`Albums listened per month, ${scope}`} unit="albums" />
              : <p className="st-empty">No listens logged for this range.</p>}
          </section>

          <section className="st-card st-span-4" aria-labelledby="ratings-title">
            <div className="st-card-head">
              <h3 id="ratings-title">Ratings</h3>
              <span className="mono">0–100</span>
            </div>
            {ratings.some((bar) => bar.value > 0) ? (
              <BarChart
                bars={ratings} label={`Rating distribution, ${scope}`} unit="albums"
                marker={average == null ? null : { value: average / 10 - 0.5, label: `avg ${average.toFixed(1)}/100` }}
              />
            ) : <p className="st-empty">No ratings yet.</p>}
          </section>

          <section className="st-card st-span-6" aria-labelledby="artists-title">
            <div className="st-card-head"><h3 id="artists-title">Top artists</h3><span className="mono">by listens</span></div>
            <Ranked
              emptyText="No artists for this range."
              items={data.topArtists.map((artist) => ({
                key: artist.id, href: artistHref(artist.slug), name: artist.name, listens: artist.listenCount, albums: artist.albumCount,
              }))}
            />
          </section>

          <section className="st-card st-span-6" aria-labelledby="genres-title">
            <div className="st-card-head"><h3 id="genres-title">Top genres</h3><span className="mono">by listens</span></div>
            <Ranked
              emptyText="No genres for this range."
              items={data.topGenres.map((genre) => ({
                key: genre.id, href: genreHref(genre.slug), name: genre.name, listens: genre.listenCount,
                albums: genre.albumCount, color: tone(genre),
              }))}
            />
          </section>

          <section className="st-card st-span-5" aria-labelledby="decades-title">
            <div className="st-card-head"><h3 id="decades-title">Release years</h3><span className="mono">albums by decade</span></div>
            {decades.length ? <BarChart bars={decades} label={`Albums by release decade, ${scope}`} unit="albums" />
              : <p className="st-empty">No release years yet.</p>}
          </section>

          <section className="st-card st-span-7" id="recent-spins" aria-labelledby="recent-title">
            <div className="st-card-head"><h3 id="recent-title">Recent spins</h3><span className="mono">latest first</span></div>
            {data.recentEvents.length ? (
              <ol className="st-recent">
                {data.recentEvents.slice(0, 8).map((event) => event.album && (
                  <li key={event.id}>
                    <Link href={`/albums/${event.album.slug}`}>
                      <span className="st-recent-cover"><CoverArt album={event.album} artists={event.album.artists} sizes="44px" /></span>
                      <span className="st-recent-text">
                        <b>{event.album.title}</b>
                        <span>{artistLine(event.album.artists)}</span>
                      </span>
                      <span className="st-recent-meta">
                        {event.album.rating != null && <span className="st-score num">{event.album.rating}<small>/100</small></span>}
                        <time className="mono" dateTime={event.listenedAt}>{dayFormat.format(new Date(event.listenedAt))}</time>
                      </span>
                    </Link>
                  </li>
                ))}
              </ol>
            ) : <p className="st-empty">Nothing spun in this range.</p>}
          </section>
        </div>
      </section>
    </div>
  );
}
