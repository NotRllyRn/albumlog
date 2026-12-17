"use client";

import { ArrowUpRight, Play, X } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";

import { AlbumSheetHost, type SheetSeed } from "@/components/public/album-sheet-host";
import { artistHref } from "@/components/public/artists-index";
import { albumHue, artistLine, CoverArt } from "@/components/public/cover-art";
import { genreHref } from "@/components/public/genres-index";
import { replayRecapEvent } from "@/components/public/recap-model";
import { BarChart, fillMonths, PeakKey, type Bar } from "@/components/public/stats-charts";
import type { StatsData } from "@/components/public/types";
import { mediaUrl } from "@/lib/media-path";

type Year = "all" | `${number}`;

const monthShort = new Intl.DateTimeFormat("en", { month: "short", timeZone: "UTC" });
const monthLong = new Intl.DateTimeFormat("en", { month: "long", year: "numeric", timeZone: "UTC" });
const dayFormat = new Intl.DateTimeFormat("en", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const integer = new Intl.NumberFormat("en");

const plural = (count: number, word: string) => `${integer.format(count)} ${word}${count === 1 ? "" : "s"}`;

function monthDrillHref(monthKey: string) {
  const [y, m] = monthKey.split("-").map(Number);
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `/?listenedFrom=${monthKey}-01&listenedTo=${monthKey}-${String(lastDay).padStart(2, "0")}`;
}

function yearParams(year: Year) {
  return year === "all" ? "" : `&listenedFrom=${year}-01-01&listenedTo=${year}-12-31`;
}

function ratingDrillHref(bucketStart: string, year: Year) {
  const low = Number(bucketStart);
  const high = low === 90 ? 100 : low + 9;
  return `/?ratingMin=${low}&ratingMax=${high}&sort=rating${yearParams(year)}`;
}

function decadeDrillHref(decadeKey: string, year: Year) {
  const start = Number(decadeKey);
  return `/?releaseFrom=${start}-01-01&releaseTo=${start + 9}-12-31${yearParams(year)}`;
}

/** Always consecutive months: Jan–Dec for a year, otherwise first listen (or a year back) through this month. */
function monthBars(rows: StatsData["monthlyCadence"], year: Year, now = new Date()): Bar[] {
  const current = now.toISOString().slice(0, 7);
  const latest = rows.at(-1)?.month ?? current;
  const months = year === "all"
    ? fillMonths(rows, rows[0]?.month ?? current, latest > current ? latest : current)
    : fillMonths(rows, `${year}-01`, `${year}-12`);
  return months.map(({ month, albums }, index) => {
    const date = new Date(`${month}-01T00:00:00Z`);
    const short = monthShort.format(date);
    const quarter = date.getUTCMonth() % 3 === 0;
    return {
      key: month, value: albums, label: monthLong.format(date), detail: albums === 0 ? "Quiet month" : "Click to inspect month",
      tick: year === "all" && (index === 0 || month.endsWith("-01")) ? `${short} ’${month.slice(2, 4)}` : quarter ? short : "",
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
    return { key: String(low), value, label: `Rated ${range}`, tick: String(low), detail: value > 0 ? "Click to browse bracket" : `Scores ${range}` };
  });
}

function decadeBars(rows: StatsData["releaseDecades"]): Bar[] {
  return rows.map(({ decade, albumCount }) => ({
    key: String(decade), value: albumCount, label: `${decade}s releases`, tick: `${String(decade).slice(2)}s`,
    detail: `Click for ${decade}–${decade + 9}`,
  }));
}

function Ranked({ items, emptyText }: {
  items: { key: string; href: string; name: string; albums: number; avatar?: string | null; dotColor?: string | null; slug?: string }[];
  emptyText: string;
}) {
  if (!items.length) return <p className="st-empty">{emptyText}</p>;
  const max = Math.max(1, items[0].albums);
  return (
    <ol className="st-ranked">
      {items.map((item, index) => (
        <li key={item.key}>
          <Link href={item.href}>
            <span className="st-rank num">{String(index + 1).padStart(2, "0")}</span>
            {item.avatar !== undefined ? (
              <span className="st-rank-avatar" style={{ "--hue": albumHue(item.slug ?? item.name) } as React.CSSProperties} aria-hidden="true">
                {item.avatar ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={item.avatar} alt="" loading="lazy" decoding="async" />
                ) : (
                  <span>{item.name.slice(0, 2).toUpperCase()}</span>
                )}
              </span>
            ) : item.dotColor !== undefined ? (
              <span className="st-rank-dot" style={{ background: item.dotColor || `hsl(${albumHue(item.slug ?? item.name)} 45% 48%)` }} aria-hidden="true" />
            ) : null}
            <span className="st-name">
              <b>{item.name}</b>
              <span className="st-meter" aria-hidden="true"><i style={{ width: `${(item.albums / max) * 100}%` }} /></span>
            </span>
            <span className="st-count num">{plural(item.albums, "album")}</span>
          </Link>
        </li>
      ))}
    </ol>
  );
}

type ChartPick = { chart: "month" | "rating" | "decade"; bar: Bar; href: string };

export function StatsView({ initial }: { initial: StatsData }) {
  const [year, setYear] = useState<Year>("all");
  const cache = useRef(new Map<Year, StatsData>([["all", initial]]));
  const [{ data, dataYear }, setResult] = useState<{ data: StatsData; dataYear: Year }>({ data: initial, dataYear: "all" });
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [chartPick, setChartPick] = useState<ChartPick | null>(null);
  const [sheetSeed, setSheetSeed] = useState<SheetSeed | null>(null);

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
    setChartPick(null);
    setFailed(false);
    setLoading(!cached);
    if (cached) setResult({ data: cached, dataYear: next });
  };

  const togglePick = (chart: ChartPick["chart"], bar: Bar, href: string) => {
    setChartPick((prev) => (prev?.chart === chart && prev.bar.key === bar.key ? null : { chart, bar, href }));
  };

  const { summary } = data;
  const seen = new Set<string>();
  const recentAlbums = data.recentEvents.filter(({ albumId }) => {
    if (seen.has(albumId)) return false;
    seen.add(albumId);
    return true;
  }).slice(0, 8);
  const topGenre = data.topGenres[0];
  const peakDecade = data.releaseDecades.reduce<StatsData["releaseDecades"][number] | null>(
    (best, row) => (!best || row.albumCount > best.albumCount ? row : best), null);
  const kpis = [
    { label: "Albums", value: integer.format(summary.totalAlbums), note: "unique records" },
    { label: "Hours", value: integer.format(Math.round(summary.totalHours)), note: "logged runtime" },
    { label: "Avg rating", value: summary.avgRating == null ? "–" : summary.avgRating.toFixed(1), note: "out of 100" },
    { label: "Favorites", value: integer.format(summary.favoritesCount), note: "hearted records" },
    { label: "Top genre", value: topGenre?.name ?? "–", note: topGenre ? plural(topGenre.albumCount, "album") : "no genres yet", text: true },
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
        <h1 className="st-title">What I’ve been playing</h1>
        <button type="button" className="btn-secondary st-replay" onClick={(event) => event.currentTarget.dispatchEvent(new Event(replayRecapEvent, { bubbles: true }))}>
          <Play aria-hidden="true" /> Replay recap
        </button>
      </header>

      <section className="st-ledger" aria-labelledby="ledger-title" aria-busy={loading}>
        <div className="st-section-head">
          <h2 id="ledger-title" className="st-summary"><span role="status">
            {failed ? "Couldn’t load that year. Showing the last view." : loading ? "Loading…" : (
              <>{scope}<span aria-hidden="true"> · </span><span className="sr-only">, </span><span className="num">{integer.format(summary.totalAlbums)}</span> {summary.totalAlbums === 1 ? "album" : "albums"} logged</>
            )}
          </span></h2>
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
              <span className="st-card-meta">
                <PeakKey bars={monthly} />
                <span className="mono">{dataYear === "all" ? "tap a bar to browse" : `Jan–Dec ${dataYear}`}</span>
              </span>
            </div>
            {monthly.some((bar) => bar.value > 0) ? (
              <BarChart
                bars={monthly}
                label={`Albums logged per month, ${scope}`}
                unit="albums"
                selectedKey={chartPick?.chart === "month" ? chartPick.bar.key : null}
                onSelectBar={(bar) => togglePick("month", bar, monthDrillHref(bar.key))}
              />
            ) : <p className="st-empty">No albums logged for this range.</p>}
            {chartPick?.chart === "month" && (
              <div className="st-drill-bar" role="status">
                <span><strong>{chartPick.bar.label}</strong> · {plural(chartPick.bar.value, "album")}</span>
                <div className="st-drill-actions">
                  <Link href={chartPick.href} className="btn-primary st-drill-btn">
                    Browse in crate <ArrowUpRight size={14} aria-hidden="true" />
                  </Link>
                  <button type="button" className="icon-btn st-drill-close" aria-label="Clear selection" onClick={() => setChartPick(null)}>
                    <X size={14} aria-hidden="true" />
                  </button>
                </div>
              </div>
            )}
          </section>

          <section className="st-card st-span-4" aria-labelledby="ratings-title">
            <div className="st-card-head">
              <h3 id="ratings-title">Ratings</h3>
              <span className="st-card-meta">
                {average != null && <span className="st-avg-pill mono">avg {average.toFixed(1)}/100</span>}
                <span className="mono">0–100</span>
              </span>
            </div>
            {ratings.some((bar) => bar.value > 0) ? (
              <BarChart
                bars={ratings}
                label={`Rating distribution, ${scope}`}
                unit="albums"
                marker={average == null ? null : { value: average / 10 - 0.5, label: `avg ${average.toFixed(1)}/100` }}
                showMarkerLabel={false}
                selectedKey={chartPick?.chart === "rating" ? chartPick.bar.key : null}
                onSelectBar={(bar) => togglePick("rating", bar, ratingDrillHref(bar.key, dataYear))}
              />
            ) : <p className="st-empty">No ratings yet.</p>}
            {chartPick?.chart === "rating" && (
              <div className="st-drill-bar" role="status">
                <span><strong>{chartPick.bar.label}</strong> · {plural(chartPick.bar.value, "album")}</span>
                <div className="st-drill-actions">
                  <Link href={chartPick.href} className="btn-primary st-drill-btn">
                    Open bracket <ArrowUpRight size={14} aria-hidden="true" />
                  </Link>
                  <button type="button" className="icon-btn st-drill-close" aria-label="Clear selection" onClick={() => setChartPick(null)}>
                    <X size={14} aria-hidden="true" />
                  </button>
                </div>
              </div>
            )}
          </section>

          <section className="st-card st-span-6" aria-labelledby="artists-title">
            <div className="st-card-head"><h3 id="artists-title">Top artists</h3><span className="mono">by albums</span></div>
            <Ranked
              emptyText="No artists for this range."
              items={data.topArtists.map((artist) => ({
                key: artist.id,
                slug: artist.slug,
                href: artistHref(artist.slug),
                name: artist.name,
                albums: artist.albumCount,
                avatar: mediaUrl(artist.imagePath, 96) ?? (artist.imageUrl?.startsWith("https://") ? artist.imageUrl : null),
              }))}
            />
          </section>

          <section className="st-card st-span-6" aria-labelledby="genres-title">
            <div className="st-card-head"><h3 id="genres-title">Top genres</h3><span className="mono">by albums</span></div>
            <Ranked
              emptyText="No genres for this range."
              items={data.topGenres.map((genre) => ({
                key: genre.id,
                slug: genre.slug,
                href: genreHref(genre.slug),
                name: genre.name,
                albums: genre.albumCount,
                dotColor: genre.colorToken,
              }))}
            />
          </section>

          <section className="st-card st-span-5" aria-labelledby="decades-title">
            <div className="st-card-head"><h3 id="decades-title">Release years</h3><span className="mono">tap a decade</span></div>
            {decades.length ? (
              <BarChart
                bars={decades}
                label={`Albums by release decade, ${scope}`}
                unit="albums"
                selectedKey={chartPick?.chart === "decade" ? chartPick.bar.key : null}
                onSelectBar={(bar) => togglePick("decade", bar, decadeDrillHref(bar.key, dataYear))}
              />
            ) : <p className="st-empty">No release years yet.</p>}
            {chartPick?.chart === "decade" && (
              <div className="st-drill-bar" role="status">
                <span><strong>{chartPick.bar.label}</strong> · {plural(chartPick.bar.value, "album")}</span>
                <div className="st-drill-actions">
                  <Link href={chartPick.href} className="btn-primary st-drill-btn">
                    Browse era <ArrowUpRight size={14} aria-hidden="true" />
                  </Link>
                  <button type="button" className="icon-btn st-drill-close" aria-label="Clear selection" onClick={() => setChartPick(null)}>
                    <X size={14} aria-hidden="true" />
                  </button>
                </div>
              </div>
            )}
          </section>

          <section className="st-card st-span-7" id="recent-spins" aria-labelledby="recent-title">
            <div className="st-card-head"><h3 id="recent-title">Recent albums</h3><span className="mono">tap to inspect</span></div>
            {recentAlbums.length ? (
              <ol className="st-recent">
                {recentAlbums.map((event) => event.album && (
                  <li key={event.id}>
                    <button
                      type="button"
                      className="st-recent-btn"
                      onClick={() => setSheetSeed({
                        id: event.album!.id,
                        slug: event.album!.slug,
                        title: event.album!.title,
                        status: event.album!.status,
                        rating: event.album!.rating,
                        favorite: event.album!.favorite,
                        releaseType: event.album!.releaseType,
                        releaseYear: event.album!.releaseYear,
                        coverPath: event.album!.coverPath,
                        coverUrl: event.album!.coverUrl,
                        artists: event.album!.artists,
                      })}
                    >
                      <span className="st-recent-cover"><CoverArt album={event.album} artists={event.album.artists} sizes="44px" thumbWidth={96} /></span>
                      <span className="st-recent-text">
                        <b>{event.album.title}</b>
                        <span>{artistLine(event.album.artists)}</span>
                      </span>
                      <span className="st-recent-meta">
                        {event.album.rating != null && <span className="st-score num">{event.album.rating}<small>/100</small></span>}
                        <time className="mono" dateTime={event.listenedAt}>{dayFormat.format(new Date(event.listenedAt))}</time>
                      </span>
                    </button>
                  </li>
                ))}
              </ol>
            ) : <p className="st-empty">No albums in this range.</p>}
          </section>
        </div>
      </section>

      <AlbumSheetHost seed={sheetSeed} onClose={() => setSheetSeed(null)} />
    </div>
  );
}
