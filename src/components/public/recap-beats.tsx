import { ArrowRight } from "lucide-react";
import Link from "next/link";

import { artistLine, CoverArt, VinylDisc } from "@/components/public/cover-art";
import type { RecapData } from "@/components/public/types";
import { formatRating } from "@/lib/catalog-filters";
import { albumAudio, dedupeAlbums, integer, plural, recapWindowLabel, wholeHours, type Beat, type BeatAudio, type RecapAlbum } from "./recap-model";
import { FinaleRack } from "./recap-rack";

function audioPicker(pool: RecapAlbum[]) {
  return (preferred: (RecapAlbum | null | undefined)[], index: number) =>
    albumAudio(preferred.find(album => album?.previewUrl) ?? pool[index % Math.max(1, pool.length)]);
}

function Arrival({ period, hours, albums }: { period: string; hours: number; albums: number }) {
  return (
    <div className="rc-center-copy rc-arrival">
      <p className="rc-kicker">{period}</p>
      <h2 className="rc-display rc-rise">
        <span className="rc-hours">{wholeHours(hours)}</span>{" "}
        on the turntable
      </h2>
      <p className="rc-album-total rc-rise rc-d1">
        <span className="rc-album-total-text">
          <strong className="num">{integer.format(albums)}</strong>{" "}
          {albums === 1 ? "album" : "albums"}
        </span>
      </p>
    </div>
  );
}

function SonicBridge({ bridge, openAlbum }: {
  bridge: NonNullable<RecapData["sonicBridge"]>; openAlbum: (album: RecapAlbum) => void;
}) {
  const sleeve = (album: RecapAlbum) => (
    <button type="button" className="rc-bridge-card" onClick={() => openAlbum(album)}>
      <span className="rc-bridge-cover"><CoverArt album={album} artists={album.artists} sizes="240px" eager /></span>
      <strong>{album.title}</strong>
      <span>{artistLine(album.artists)}</span>
    </button>
  );
  return (
    <div className="rc-bridge-pair rc-rise rc-d1" role="group" aria-label="Linked records">
      {sleeve(bridge.from)}
      <div className="rc-bridge-link">
        <svg className="rc-bridge-svg" viewBox="0 0 100 8" preserveAspectRatio="none" aria-hidden="true">
          <path d="M0 4h100" vectorEffect="non-scaling-stroke" />
        </svg>
        <span className="rc-bridge-score">{Math.round(bridge.score * 100)}% sonic match</span>
      </div>
      {sleeve(bridge.to)}
    </div>
  );
}

function finaleBeat(key: string, albums: RecapAlbum[], audio: BeatAudio | null): Beat {
  const hasPreviews = albums.some(album => album.previewUrl);
  const hasCoverOnly = albums.some(album => !album.previewUrl);
  return {
    key, label: "Finale", formation: "rack", durationMs: 0, interactive: true,
    foregroundIds: albums.map(album => album.id), heroAlbum: albums[0] ?? null, audio,
    rackAudio: albums.flatMap(album => albumAudio(album) ?? []),
    render: ({ close, ...controls }) => (
      <div className="rc-finale">
        <div className="rc-finale-head">
          <h2 className="rc-display rc-rise">The listening rack</h2>
          {albums.length > 0 && (
            <p className="rc-lede rc-rise rc-d1">
              {hasPreviews ? <>
                <span className="rc-pointer-copy">Hover or focus a sleeve to hear a track. Select it for the notes.</span>
                <span className="rc-touch-copy">
                  {hasCoverOnly
                    ? "Tap to preview. Tap again for notes. Cover-only sleeves open immediately."
                    : "Tap to preview. Tap again for notes."}
                </span>
              </> : "Open a sleeve for the notes."}
            </p>
          )}
        </div>
        {albums.length > 0 && <FinaleRack albums={albums} {...controls} />}
        <div className="rc-finale-actions">
          <Link href="/" className="rc-btn-primary" onClick={close}>Browse the crate <ArrowRight size={15} aria-hidden="true" /></Link>
          <Link href="/stats" className="rc-btn-ghost" onClick={close}>Full stats</Link>
        </div>
      </div>
    ),
  };
}

export function buildIntroBeats(data: RecapData | null): Beat[] {
  const summary = data?.archiveSummary;
  const favorites = summary?.favoriteAlbums ?? [];
  const backdrop = data?.backdropCovers ?? [];
  const pool = dedupeAlbums([favorites, backdrop], 16);
  const bridge = data?.sonicBridge ?? null;
  const playable = pool.filter((album) => album.previewUrl);

  const pickAudio = audioPicker(playable);

  const hero1 = pool[0] ?? null;
  const hero2 = pool[1] ?? hero1;
  const hero3 = bridge?.from ?? pool[2] ?? hero1;
  const rackAlbums = pool.slice(0, 6);

  return [
    {
      key: "tour-arrival",
      label: "Overview",
      formation: "cloud",
      durationMs: 7000,
      heroAlbum: hero1,
      audio: pickAudio([hero1], 0),
      render: () => (
        summary ? <Arrival period="The archive · All time" hours={summary.totalHours} albums={summary.totalAlbums} /> : (
          <div className="rc-center-copy">
            <h2 className="rc-display">Every album, front to back</h2>
            <p className="rc-lede">Open a sleeve for the record, its score and the notes.</p>
          </div>
        )
      ),
    },
    {
      key: "tour-crate",
      label: "The crate",
      formation: "cascade",
      durationMs: 7200,
      heroAlbum: hero2,
      focusIds: pool.slice(0, 4).map((a) => a.id),
      audio: pickAudio([hero2, pool[3]], 1),
      render: ({ openInCrate, lightSleeve }) => (
        <div className="rc-split-copy">
          <p className="rc-kicker">The crate</p>
          <h2 className="rc-display rc-rise">Pull a sleeve from the bin</h2>
          <p className="rc-lede rc-rise rc-d1">
            Open a sleeve to read the notes, slide out the vinyl and cue a track.
          </p>
          {pool.length > 0 && (
            <ul className="rc-mini-list rc-rise rc-d2" onMouseLeave={() => lightSleeve(null)}>
              {pool.slice(0, 3).map((album, index) => (
                <li key={album.id}>
                  <button
                    type="button"
                    className="rc-mini-row"
                    onClick={() => openInCrate(album)}
                    onMouseEnter={() => lightSleeve(album.id)}
                    onFocus={() => lightSleeve(album.id)}
                    onBlur={() => lightSleeve(null)}
                  >
                    <span className="rc-mini-index num">{String(index + 1).padStart(2, "0")}</span>
                    <span className="rc-mini-text">
                      <strong>{album.title}</strong>
                      <span>{artistLine(album.artists)}</span>
                    </span>
                    {album.rating != null && <span className="rc-mini-score num">{album.rating}</span>}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      ),
    },
    {
      key: "tour-graph",
      label: "Sound graph",
      formation: "constellation",
      foregroundIds: bridge ? [bridge.from.id, bridge.to.id] : [],
      durationMs: 7800,
      heroAlbum: hero3,
      audio: pickAudio([bridge?.from, bridge?.to, pool[2]], 2),
      render: ({ openInCrate, close }) => (
        <div className="rc-bridge-layout">
          <div className="rc-split-copy">
            <p className="rc-kicker">Sound graph</p>
            <h2 className="rc-display rc-rise">How these records connect</h2>
            <p className="rc-lede rc-rise rc-d1">
              Explore the records that sound closest to one another across the archive.
            </p>
            {summary && summary.topGenres.length > 0 && (
              <ul className="rc-genre-pills rc-rise rc-d2">
                {summary.topGenres.slice(0, 4).map((genre) => (
                  <li key={genre.id}>{genre.name}</li>
                ))}
              </ul>
            )}
            <Link href="/graph" className="rc-text-link rc-rise rc-d3" onClick={close}>
              Open similarity graph <ArrowRight aria-hidden="true" />
            </Link>
          </div>
          {bridge && <SonicBridge bridge={bridge} openAlbum={openInCrate} />}
        </div>
      ),
    },
    finaleBeat("tour-finale", rackAlbums, pickAudio(rackAlbums, 0)),
  ];
}

export function buildRecapBeats(data: RecapData, replay: boolean): Beat[] {
  const newAlbums = data.newAlbums;
  const mostSpun = data.mostSpunAlbum;
  const bridge = data.sonicBridge;
  const backdrop = data.backdropCovers;
  const favorites = data.archiveSummary.favoriteAlbums;

  const ratedPool = [...newAlbums, ...(mostSpun ? [mostSpun] : [])]
    .filter((album) => album.rating != null)
    .sort((a, b) => (b.rating ?? -1) - (a.rating ?? -1));
  const peakAlbum = ratedPool[0] ?? favorites[0] ?? newAlbums[0] ?? mostSpun ?? null;
  const peakLabel = !ratedPool.length && favorites[0] ? "Archive favorite" : "The peak";

  const playable = dedupeAlbums([
    newAlbums, mostSpun ? [mostSpun] : [], bridge ? [bridge.from, bridge.to] : [], favorites, backdrop,
  ].map(group => group.filter(album => album.previewUrl)));

  const pickAudio = audioPicker(playable);

  const period = recapWindowLabel(data, replay);
  const openingHero = newAlbums[0] ?? mostSpun ?? backdrop[0] ?? null;
  const rackAlbums = dedupeAlbums([peakAlbum ? [peakAlbum] : [], playable.slice(0, 3), newAlbums, bridge ? [bridge.from, bridge.to] : [], backdrop], 6);

  const beats: Beat[] = [];

  // Beat 1: Arrival
  beats.push({
    key: "recap-arrival",
    label: "Arrival",
    formation: "cloud",
    durationMs: 6800,
    heroAlbum: openingHero,
    audio: pickAudio([openingHero, mostSpun], 0),
    render: () => <Arrival period={period} hours={data.windowHours} albums={data.windowAlbumCount} />,
  });

  // Beat 2: First Spins cascade (when new albums landed in the window)
  if (newAlbums.length > 0) {
    const featuredNew = newAlbums.slice(0, 4);
    beats.push({
      key: "recap-first-spins",
      label: "First spins",
      formation: "cascade",
      durationMs: 7600,
      heroAlbum: featuredNew[0],
      focusIds: featuredNew.map((a) => a.id),
      audio: pickAudio([featuredNew[1], featuredNew[0]], 2),
      render: ({ openInCrate, lightSleeve }) => (
        <div className="rc-split-copy">
          <p className="rc-kicker">First spins</p>
          <h2 className="rc-display rc-rise">New to the crate</h2>
          <p className="rc-lede rc-rise rc-d1">
            {newAlbums.length === 1
              ? "One record got its first full playthrough."
              : `${plural(newAlbums.length, "record")} entered the archive for the first time.`}
          </p>
          <ul className="rc-mini-list rc-rise rc-d2" onMouseLeave={() => lightSleeve(null)}>
            {featuredNew.map((album, index) => (
              <li key={album.id}>
                <button
                  type="button"
                  className="rc-mini-row"
                  onClick={() => openInCrate(album)}
                  onMouseEnter={() => lightSleeve(album.id)}
                  onFocus={() => lightSleeve(album.id)}
                  onBlur={() => lightSleeve(null)}
                >
                  <span className="rc-mini-index num">{String(index + 1).padStart(2, "0")}</span>
                  <span className="rc-mini-text">
                    <strong>{album.title}</strong>
                    <span>{artistLine(album.artists)}{album.releaseYear ? ` · ${album.releaseYear}` : ""}</span>
                  </span>
                  {album.rating != null && <span className="rc-mini-score num">{album.rating}</span>}
                </button>
              </li>
            ))}
          </ul>
        </div>
      ),
    });
  }

  // Beat 3: On Repeat (when an album was re-listened or when there are no first-time albums)
  if (mostSpun && (mostSpun.playCount >= 2 || newAlbums.length === 0)) {
    beats.push({
      key: "recap-repeat",
      label: "On repeat",
      formation: "cascade",
      durationMs: 7600,
      heroAlbum: mostSpun,
      focusIds: [mostSpun.id, ...backdrop.slice(0, 3).map((a) => a.id)],
      audio: pickAudio([mostSpun], 2),
      render: ({ openInCrate }) => (
        <div className="rc-split-copy">
          <p className="rc-kicker">On repeat</p>
          <h2 className="rc-display rc-rise">{mostSpun.title}</h2>
          <p className="rc-repeat-artist rc-rise rc-d1">{artistLine(mostSpun.artists)}</p>
          <div className="rc-repeat-stats rc-rise rc-d2">
            {mostSpun.rating != null && (
              <div>
                <span className="rc-stat-num num">{mostSpun.rating}<small>/100</small></span>
                <span className="rc-stat-label">archive score</span>
              </div>
            )}
            {mostSpun.releaseYear && (
              <div>
                <span className="rc-stat-num num">{mostSpun.releaseYear}</span>
                <span className="rc-stat-label">released</span>
              </div>
            )}
          </div>
          <button type="button" className="rc-text-link rc-rise rc-d3" onClick={() => openInCrate(mostSpun)}>
            Inspect sleeve &amp; notes <ArrowRight aria-hidden="true" />
          </button>
        </div>
      ),
    });
  }

  // Beat 4: Common Thread (Top Genre + Top Artist + Sonic Bridge)
  if (data.topGenre || bridge || data.topArtist) {
    const threadHero = bridge?.from ?? openingHero;
    beats.push({
      key: "recap-thread",
      label: "Sonic bridge",
      formation: "constellation",
      foregroundIds: bridge ? [bridge.from.id, bridge.to.id] : [],
      durationMs: 8000,
      heroAlbum: threadHero,
      audio: pickAudio([bridge?.from, bridge?.to, openingHero], 3),
      render: ({ openInCrate, close }) => (
        <div className="rc-bridge-layout">
          <div className="rc-split-copy">
            <p className="rc-kicker">Sonic bridge</p>
            <h2 className="rc-display rc-rise">
              {data.topGenre ? `Mostly ${data.topGenre.name}` : data.topArtist ? `Led by ${data.topArtist.name}` : "Connected by sound"}
            </h2>
            <p className="rc-lede rc-rise rc-d1">
              {data.topGenre && data.topArtist
                ? `${plural(data.topGenre.albumCount, "album")} in the collection this period. ${data.topArtist.name} led the rotation.`
                : data.topGenre
                  ? `${plural(data.topGenre.albumCount, "album")} from this genre in the rotation.`
                  : "Two records from the archive tied together by audio similarity."}
            </p>
            {data.topGenre && (
              <Link href={`/?genre=${encodeURIComponent(data.topGenre.slug)}`} className="rc-text-link rc-rise rc-d2" onClick={close}>
                Browse {data.topGenre.name} <ArrowRight aria-hidden="true" />
              </Link>
            )}
          </div>
          {bridge && <SonicBridge bridge={bridge} openAlbum={openInCrate} />}
        </div>
      ),
    });
  }

  // Beat 5: The Peak (Hero Vinyl Spotlight)
  if (peakAlbum) {
    const score = formatRating(peakAlbum.rating);
    beats.push({
      key: "recap-peak",
      label: "The peak",
      formation: "spotlight",
      foregroundIds: [peakAlbum.id],
      durationMs: 8400,
      heroAlbum: peakAlbum,
      audio: pickAudio([peakAlbum], 2),
      render: ({ paused, openInCrate }) => (
        <div className="rc-spotlight">
          <div className="rc-spotlight-stage" data-paused={paused || undefined}>
            <VinylDisc album={peakAlbum} className="rc-spotlight-vinyl" />
            <button type="button" className="rc-spotlight-sleeve" onClick={() => openInCrate(peakAlbum)} aria-label={`Open ${peakAlbum.title} in crate`}>
              <CoverArt album={peakAlbum} artists={peakAlbum.artists} sizes="340px" eager />
            </button>
          </div>
          <div className="rc-spotlight-copy">
            <p className="rc-kicker">{peakLabel}</p>
            {score && (
              <p className="rc-peak-score num rc-rise">
                {score}<span>/100</span>
              </p>
            )}
            <h2 className="rc-display rc-rise rc-d1">{peakAlbum.title}</h2>
            <p className="rc-repeat-artist rc-rise rc-d2">
              {artistLine(peakAlbum.artists)}
              {peakAlbum.releaseYear ? ` · ${peakAlbum.releaseYear}` : ""}
            </p>
            <button type="button" className="rc-text-link rc-rise rc-d3" onClick={() => openInCrate(peakAlbum)}>
              Read notes in the crate <ArrowRight aria-hidden="true" />
            </button>
          </div>
        </div>
      ),
    });
  }

  beats.push(finaleBeat("recap-finale", rackAlbums, pickAudio(rackAlbums, 0)));
  return beats;
}
