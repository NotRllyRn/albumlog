"use client";

import { ArrowRight, Shuffle } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { artistLine, CoverArt } from "@/components/public/cover-art";
import { isTouchPrimary } from "@/components/public/theme";
import type { RecapData } from "@/components/public/types";
import {
  albumAudio,
  createDistinctAudioPicker,
  dedupeAlbums,
  integer,
  plural,
  recapBackdropMax,
  recapWindowLabel,
  wholeHours,
  type Beat,
  type BeatAudio,
  type RecapAlbum,
} from "./recap-model";
import { AcousticBridgeCanvas, FlyingSleevesField } from "./recap-physics";
import { FinaleRack } from "./recap-rack";
import { CrateFlipDeck, TurntableDeck } from "./recap-turntable";

const GENRE_FREQS = [1.0, 1.42, 0.72, 1.18] as const;

function ScaleChapter({
  period,
  hours,
  albumsCount,
  artistsCount,
  sleeves,
  paused,
  reduced,
  skipCountUp,
  activeAudioSlug,
  auditionAlbum,
  openInCrate,
  onInteractChange,
}: {
  period: string;
  hours: number;
  albumsCount: number;
  artistsCount?: number;
  sleeves: RecapAlbum[];
  paused: boolean;
  reduced: boolean;
  skipCountUp: boolean;
  activeAudioSlug: string | null;
  auditionAlbum: (album: RecapAlbum) => void;
  openInCrate: (album: RecapAlbum) => void;
  onInteractChange: (interacting: boolean) => void;
}) {
  const [displayHours, setDisplayHours] = useState(hours);
  const [displayAlbums, setDisplayAlbums] = useState(albumsCount);
  const [scatterNonce, setScatterNonce] = useState(0);
  const centerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (reduced || skipCountUp || (hours < 2 && albumsCount < 2)) return;
    let raf = 0;
    const duration = 560;
    const start = performance.now();
    const startHours = hours >= 1 ? Math.max(1, hours * 0.62) : hours;
    const startAlbums = albumsCount >= 2 ? Math.max(1, Math.floor(albumsCount * 0.62)) : albumsCount;

    const tick = (now: number) => {
      const p = Math.min(1, (now - start) / duration);
      const eased = 1 - Math.pow(1 - p, 3);
      setDisplayHours(p >= 1 ? hours : startHours + (hours - startHours) * eased);
      setDisplayAlbums(p >= 1 ? albumsCount : Math.round(startAlbums + (albumsCount - startAlbums) * eased));
      if (p < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [hours, albumsCount, reduced, skipCountUp]);

  const shownHours = reduced || skipCountUp ? hours : displayHours;
  const shownAlbums = reduced || skipCountUp ? albumsCount : displayAlbums;

  return (
    <div className="rc-scale">
      <FlyingSleevesField
        albums={sleeves}
        paused={paused}
        reduced={reduced}
        activeAudioSlug={activeAudioSlug}
        scatterNonce={scatterNonce}
        safeZoneRef={centerRef}
        auditionAlbum={auditionAlbum}
        openInCrate={openInCrate}
        onInteractChange={onInteractChange}
      />

      <div ref={centerRef} className="rc-scale-center rc-arrival">
        <p className="rc-kicker">{period}</p>
        <h2 className="rc-display rc-rise">
          <span className="rc-hours">{wholeHours(shownHours)}</span>{" "}
          on the turntable
        </h2>
        <p className="rc-album-total rc-rise rc-d1">
          <span className="rc-album-total-text">
            <strong>{integer.format(shownAlbums)}</strong>{" "}
            {albumsCount === 1 ? "album" : "albums"}
            {artistsCount != null && artistsCount > 0 && (
              <>
                {" · "}
                <strong>{integer.format(artistsCount)}</strong>{" "}
                {artistsCount === 1 ? "artist" : "artists"}
              </>
            )}
          </span>
        </p>

        {sleeves.length > 0 && (
          <div className="rc-scale-actions rc-rise rc-d2">
            {!reduced && (
              <button
                type="button"
                className="rc-scatter-btn"
                onClick={() => setScatterNonce((n) => n + 1)}
                aria-label="Toss flying sleeves around the room"
              >
                <Shuffle size={13} aria-hidden="true" />
                <span>Toss crate</span>
              </button>
            )}
            <p className="rc-scale-hint">
              {reduced ? (
                "Select any sleeve to audition or inspect"
              ) : (
                <>
                  <span className="rc-pointer-copy">Drag to fling · Click to audition or open notes</span>
                  <span className="rc-touch-copy">Drag to fling · Tap to audition or open notes</span>
                </>
              )}
            </p>
          </div>
        )}
      </div>
    </div>
  );
}

function SonicBridgeChapter({
  kicker,
  title,
  lede,
  genres,
  bridge,
  linkHref,
  linkLabel,
  paused,
  reduced,
  activeAudioSlug,
  auditionAlbum,
  onSleeveTap,
  close,
}: {
  kicker: string;
  title: string;
  lede: ReactNode;
  genres: { id: string; slug: string; name: string }[];
  bridge: RecapData["sonicBridge"];
  linkHref: string;
  linkLabel: string;
  paused: boolean;
  reduced: boolean;
  activeAudioSlug: string | null;
  auditionAlbum: (album: RecapAlbum) => void;
  onSleeveTap: (album: RecapAlbum) => void;
  close: () => void;
}) {
  const [selectedGenre, setSelectedGenre] = useState(0);
  const [pluckNonce, setPluckNonce] = useState(0);
  const activeFreq = GENRE_FREQS[selectedGenre % GENRE_FREQS.length];
  const isMetadataEdge = bridge?.mode === "metadata";
  const matchUnit = isMetadataEdge ? "shared vibe" : "sonic match";
  const matchPill = isMetadataEdge ? "Same wavelength" : "Sonically close";

  return (
    <div className="rc-bridge">
      <div className="rc-bridge-content">
        <p className="rc-kicker">{kicker}</p>
        <h2 className="rc-chapter-title rc-rise">{title}</h2>
        <p className="rc-chapter-lead rc-bridge-lead rc-rise rc-d1">{lede}</p>

        {genres.length > 0 && (
          <div className="rc-genre-tags rc-rise rc-d1" role="group" aria-label="Tune acoustic wave by genre">
            {genres.map((genre, idx) => (
              <button
                key={genre.id}
                type="button"
                className="rc-genre-tag"
                data-active={selectedGenre === idx || undefined}
                aria-pressed={selectedGenre === idx}
                onClick={() => {
                  setSelectedGenre(idx);
                  setPluckNonce((n) => n + 1);
                }}
              >
                {genre.name}
              </button>
            ))}
          </div>
        )}

        {bridge && (
          <div className="rc-bridge-stage rc-rise rc-d2" role="group" aria-label="Sonically linked albums">
            <button
              type="button"
              className="rc-bridge-sleeve rc-bridge-left"
              data-playing={activeAudioSlug === bridge.from.slug || undefined}
              onMouseEnter={() => { if (!isTouchPrimary()) auditionAlbum(bridge.from); }}
              onFocus={() => { if (!isTouchPrimary()) auditionAlbum(bridge.from); }}
              onClick={() => onSleeveTap(bridge.from)}
            >
              <span className="rc-bridge-sleeve-img">
                <CoverArt album={bridge.from} artists={bridge.from.artists} sizes="248px" eager />
                {activeAudioSlug === bridge.from.slug && (
                  <span className="rc-flying-eq" aria-hidden="true">
                    <i /><i /><i />
                  </span>
                )}
              </span>
              <span className="rc-bridge-sleeve-title">{bridge.from.title}</span>
              <span className="rc-bridge-sleeve-artist">{artistLine(bridge.from.artists)}</span>
            </button>

            <div className="rc-bridge-tether" title="Click or move across to pluck the acoustic wave">
              <AcousticBridgeCanvas
                freq={activeFreq}
                pluckNonce={pluckNonce}
                paused={paused}
                reduced={reduced}
                label={`Acoustic similarity wave connecting ${bridge.from.title} and ${bridge.to.title}: ${Math.round(bridge.score * 100)}% ${matchUnit}`}
              />
              <div className="rc-bridge-badge">
                <span className="rc-bridge-pill">{matchPill}</span>
                <span className="rc-bridge-match num">{Math.round(bridge.score * 100)}% {matchUnit}</span>
              </div>
            </div>

            <button
              type="button"
              className="rc-bridge-sleeve rc-bridge-right"
              data-playing={activeAudioSlug === bridge.to.slug || undefined}
              onMouseEnter={() => { if (!isTouchPrimary()) auditionAlbum(bridge.to); }}
              onFocus={() => { if (!isTouchPrimary()) auditionAlbum(bridge.to); }}
              onClick={() => onSleeveTap(bridge.to)}
            >
              <span className="rc-bridge-sleeve-img">
                <CoverArt album={bridge.to} artists={bridge.to.artists} sizes="248px" eager />
                {activeAudioSlug === bridge.to.slug && (
                  <span className="rc-flying-eq" aria-hidden="true">
                    <i /><i /><i />
                  </span>
                )}
              </span>
              <span className="rc-bridge-sleeve-title">{bridge.to.title}</span>
              <span className="rc-bridge-sleeve-artist">{artistLine(bridge.to.artists)}</span>
            </button>
          </div>
        )}

        <Link href={linkHref} className="rc-text-link rc-bridge-cta rc-rise rc-d3" onClick={close}>
          {linkLabel} <ArrowRight size={14} aria-hidden="true" />
        </Link>
      </div>
    </div>
  );
}

function finaleBeat(key: string, albums: RecapAlbum[], audio: BeatAudio | null): Beat {
  const hasPreviews = albums.some((album) => album.previewUrl);
  const hasCoverOnly = albums.some((album) => !album.previewUrl);
  const heroAlbum = albums.find((album) => album.slug === audio?.albumSlug) ?? albums[0] ?? null;

  return {
    key,
    label: "Finale",
    formation: "rack",
    durationMs: 0,
    interactive: true,
    foregroundIds: albums.map((album) => album.id),
    heroAlbum,
    audio,
    rackAudio: albums.flatMap((album) => albumAudio(album) ?? []),
    render: ({ close, activeAudioSlug, isPlaying, auditionAlbum, tappedSlug, onSleeveTap }) => (
      <div className="rc-finale">
        <div className="rc-finale-head">
          <h2 className="rc-chapter-title rc-rise">The listening rack</h2>
          {albums.length > 0 && (
            <p className="rc-chapter-lead rc-finale-lead rc-rise rc-d1">
              {hasPreviews ? (
                <>
                  <span className="rc-pointer-copy">Hover or focus a sleeve to pull the vinyl and hear a track. Select it for the notes.</span>
                  <span className="rc-touch-copy">
                    {hasCoverOnly
                      ? "Tap to preview. Tap again for notes. Cover-only sleeves open immediately."
                      : "Tap to preview. Tap again for notes."}
                  </span>
                </>
              ) : (
                "Select any sleeve to read the notes."
              )}
            </p>
          )}
        </div>

        {albums.length > 0 && (
          <FinaleRack
            albums={albums}
            activeAudioSlug={activeAudioSlug}
            isPlaying={isPlaying}
            tappedSlug={tappedSlug}
            auditionAlbum={auditionAlbum}
            onSleeveTap={onSleeveTap}
          />
        )}

        <div className="rc-finale-actions rc-rise rc-d2">
          <Link href="/" className="rc-btn-primary" onClick={close}>
            <span>Browse the crate</span>
            <ArrowRight size={15} aria-hidden="true" />
          </Link>
          <Link href="/stats" className="rc-btn-ghost" onClick={close}>
            <span>Full stats</span>
          </Link>
        </div>
      </div>
    ),
  };
}

export function buildIntroBeats(data: RecapData | null): Beat[] {
  const summary = data?.archiveSummary;
  const favorites = summary?.favoriteAlbums ?? [];
  const backdrop = data?.backdropCovers ?? [];
  const pool = dedupeAlbums([favorites, backdrop], recapBackdropMax);
  const bridge = data?.sonicBridge ?? null;
  const pickAudio = createDistinctAudioPicker(pool);

  const hero1 = pool[0] ?? null;
  const turntableHero = favorites[0] ?? pool[2] ?? hero1;
  const crateAlbums = pool.slice(0, 4);
  const rackAlbums = pool.slice(0, 6);
  const physicsSleeves = pool.slice(0, 10);
  const physicsIds = pool.length > 18 ? physicsSleeves.map((album) => album.id) : [];

  // Reserve focal chapter tracks FIRST so every visible turntable, crate row, and bridge matches its audio,
  // then pick Beat 0's ambient opener from the remaining pool so all 5 chapters play distinct tracks.
  const turntableAudio = turntableHero ? pickAudio([turntableHero, pool[2], pool[4]], 2) : null;
  const crateAudio = crateAlbums.length > 0 ? pickAudio(crateAlbums, 1) : null;
  const initialCrateIndex = Math.max(0, crateAlbums.findIndex((a) => a.slug === crateAudio?.albumSlug));
  const crateHero = crateAlbums[initialCrateIndex] ?? crateAlbums[0] ?? hero1;
  const bridgeAudio = pickAudio([bridge?.from, bridge?.to, pool[3], pool[4]], 3);
  const bridgeHero = bridge && bridgeAudio?.albumSlug === bridge.to.slug
    ? bridge.to
    : (bridge?.from ?? pool[3] ?? hero1);
  const finaleAudio = pickAudio(rackAlbums, 4);
  const scaleAudio = pickAudio([...physicsSleeves, hero1], 0);
  const scaleHero = pool.find((a) => a.slug === scaleAudio?.albumSlug) ?? hero1;

  const beats: Beat[] = [
    {
      key: "tour-scale",
      label: "The archive",
      formation: "cloud",
      durationMs: 8800,
      heroAlbum: scaleHero,
      foregroundIds: physicsIds,
      audio: scaleAudio,
      render: ({ paused, reduced, skipCountUp, activeAudioSlug, auditionAlbum, openInCrate, onInteractChange }) =>
        summary ? (
          <ScaleChapter
            period="The archive · All time"
            hours={summary.totalHours}
            albumsCount={summary.totalAlbums}
            artistsCount={summary.totalArtists}
            sleeves={physicsSleeves}
            paused={paused}
            reduced={reduced}
            skipCountUp={skipCountUp}
            activeAudioSlug={activeAudioSlug}
            auditionAlbum={auditionAlbum}
            openInCrate={openInCrate}
            onInteractChange={onInteractChange}
          />
        ) : (
          <div className="rc-scale">
            <div className="rc-scale-center rc-arrival">
              <p className="rc-kicker">The archive</p>
              <h2 className="rc-display">Every album, front to back</h2>
              <p className="rc-chapter-lead">Open any sleeve in the crate for its score, tracks, and notes.</p>
            </div>
          </div>
        ),
    },
  ];

  if (crateAlbums.length > 0) {
    beats.push({
      key: "tour-crate",
      label: "The crate",
      formation: "cascade",
      durationMs: 8800,
      heroAlbum: crateHero,
      initialCrateIndex,
      focusIds: crateAlbums.map((a) => a.id),
      foregroundIds: crateAlbums.map((a) => a.id),
      audio: crateAudio,
      render: ({ activeAudioSlug, auditionAlbum, openInCrate, selectedCrateIndex, onSelectCrateIndex }) => (
        <CrateFlipDeck
          kicker="The crate"
          title="Pull a sleeve from the bin"
          lede={
            <>
              <span className="rc-pointer-copy">Hover or focus any row to whip its sleeve forward and slide the vinyl out. Select to read the notes.</span>
              <span className="rc-touch-copy">Tap a row to preview, tap again for notes.</span>
            </>
          }
          albums={crateAlbums}
          initialSelectedIndex={initialCrateIndex}
          selectedIndex={selectedCrateIndex}
          onSelectIndex={onSelectCrateIndex}
          activeAudioSlug={activeAudioSlug}
          auditionAlbum={auditionAlbum}
          openInCrate={openInCrate}
        />
      ),
    });
  }

  if (turntableHero) {
    beats.push({
      key: "tour-turntable",
      label: "On the deck",
      formation: "spotlight",
      durationMs: 9200,
      heroAlbum: turntableHero,
      foregroundIds: [turntableHero.id],
      audio: turntableAudio,
      render: ({ paused, reduced, tonearmCued, onTonearmToggle, rpm, onRpmToggle, openInCrate, onInteractChange, onPlatterHoldChange }) => (
        <TurntableDeck
          badge="Archive favorite"
          album={turntableHero}
          note="Lift the tonearm to pause playback, flip 33 / 45 RPM to shift speed, or hold the platter to brake and spin."
          variant="repeat"
          paused={paused}
          reduced={reduced}
          tonearmCued={tonearmCued}
          onTonearmToggle={onTonearmToggle}
          rpm={rpm}
          onRpmToggle={onRpmToggle}
          openInCrate={openInCrate}
          onInteractChange={onInteractChange}
          onPlatterHoldChange={onPlatterHoldChange}
        />
      ),
    });
  }

  beats.push({
    key: "tour-bridge",
    label: "Sound graph",
    formation: "constellation",
    durationMs: 9000,
    heroAlbum: bridgeHero,
    foregroundIds: bridge ? [bridge.from.id, bridge.to.id] : [],
    audio: bridgeAudio,
    render: ({ paused, reduced, activeAudioSlug, auditionAlbum, onSleeveTap, close }) => (
      <SonicBridgeChapter
        kicker="Sound graph"
        title="How these records connect"
        lede={
          bridge ? (
            <>
              Records mapped by acoustic similarity across the archive.{" "}
              <span className="rc-pointer-copy">Hover either sleeve to hear the link, or pluck the wave.</span>
              <span className="rc-touch-copy">Tap a sleeve to preview, tap again for notes, or pluck the wave.</span>
            </>
          ) : "Records mapped by acoustic similarity across the archive."
        }
        genres={(summary?.topGenres ?? []).slice(0, 4)}
        bridge={bridge}
        linkHref="/graph"
        linkLabel="Open similarity graph"
        paused={paused}
        reduced={reduced}
        activeAudioSlug={activeAudioSlug}
        auditionAlbum={auditionAlbum}
        onSleeveTap={onSleeveTap}
        close={close}
      />
    ),
  });

  beats.push(finaleBeat("tour-finale", rackAlbums, finaleAudio));
  return beats;
}

export function buildRecapBeats(data: RecapData, replay = false): Beat[] {
  const newAlbums = data.newAlbums;
  const mostSpun = data.mostSpunAlbum;
  const bridge = data.sonicBridge;
  const backdrop = data.backdropCovers;
  const favorites = data.archiveSummary.favoriteAlbums;
  const pool = dedupeAlbums([newAlbums, mostSpun ? [mostSpun] : [], favorites, backdrop], recapBackdropMax);

  const ratedPool = [...newAlbums, ...(mostSpun ? [mostSpun] : [])]
    .filter((album) => album.rating != null)
    .sort((a, b) => (b.rating ?? -1) - (a.rating ?? -1));
  const peakAlbum = ratedPool[0] ?? favorites[0] ?? newAlbums[0] ?? mostSpun ?? null;
  const peakBadge = !ratedPool.length && favorites[0] ? "Archive favorite" : "The peak";

  const playablePool = dedupeAlbums([
    newAlbums,
    mostSpun ? [mostSpun] : [],
    bridge ? [bridge.from, bridge.to] : [],
    favorites,
    backdrop,
  ], recapBackdropMax);
  const pickAudio = createDistinctAudioPicker(playablePool);

  const period = recapWindowLabel(data, replay);
  const openingHero = newAlbums[0] ?? mostSpun ?? backdrop[0] ?? null;
  const featuredNew = newAlbums.slice(0, 4);
  const hasRepeat = Boolean(mostSpun && (mostSpun.playCount >= 2 || newAlbums.length === 0));
  const primaryTurntableAlbum = hasRepeat ? mostSpun : peakAlbum;
  const primaryIsRepeat = Boolean(hasRepeat && mostSpun);
  const hasSecondaryPeak = Boolean(primaryIsRepeat && peakAlbum && peakAlbum.id !== mostSpun?.id);
  const hasBridgeBeat = Boolean(data.topGenre || bridge || data.topArtist);

  const rackAlbums = dedupeAlbums(
    [
      peakAlbum ? [peakAlbum] : [],
      playablePool.filter((a) => a.previewUrl).slice(0, 3),
      newAlbums,
      bridge ? [bridge.from, bridge.to] : [],
      backdrop,
    ],
    6,
  );
  const physicsSleeves = pool.slice(0, 10);
  const physicsIds = pool.length > 18 ? physicsSleeves.map((album) => album.id) : [];

  // Reserve focal chapter tracks FIRST before picking Beat 0's ambient opener.
  const primaryTurntableAudio = primaryTurntableAlbum ? pickAudio([primaryTurntableAlbum, mostSpun, peakAlbum], 2) : null;
  const secondaryPeakAudio = hasSecondaryPeak && peakAlbum ? pickAudio([peakAlbum], 4) : null;
  const crateAudio = featuredNew.length > 0 ? pickAudio(featuredNew, 1) : null;
  const initialCrateIndex = Math.max(0, featuredNew.findIndex((a) => a.slug === crateAudio?.albumSlug));
  const crateHero = featuredNew[initialCrateIndex] ?? featuredNew[0] ?? openingHero;
  const bridgeAudio = hasBridgeBeat ? pickAudio([bridge?.from, bridge?.to, openingHero], 3) : null;
  const bridgeHero = bridge && bridgeAudio?.albumSlug === bridge.to.slug
    ? bridge.to
    : (bridge?.from ?? openingHero);
  const finaleAudio = pickAudio(rackAlbums, 5);
  const scaleAudio = pickAudio([...physicsSleeves, openingHero, mostSpun], 0);
  const scaleHero = pool.find((a) => a.slug === scaleAudio?.albumSlug) ?? openingHero;

  const beats: Beat[] = [];

  // Beat 0: Arrival (Monumental typography + 2D physics sleeves over 48-record ocean)
  beats.push({
    key: "recap-scale",
    label: "Arrival",
    formation: "cloud",
    durationMs: 8600,
    heroAlbum: scaleHero,
    foregroundIds: physicsIds,
    audio: scaleAudio,
    render: ({ paused, reduced, skipCountUp, activeAudioSlug, auditionAlbum, openInCrate, onInteractChange }) => (
      <ScaleChapter
        period={period}
        hours={data.windowHours}
        albumsCount={data.windowAlbumCount}
        sleeves={physicsSleeves}
        paused={paused}
        reduced={reduced}
        skipCountUp={skipCountUp}
        activeAudioSlug={activeAudioSlug}
        auditionAlbum={auditionAlbum}
        openInCrate={openInCrate}
        onInteractChange={onInteractChange}
      />
    ),
  });

  // Beat 1: First Spins (3D spring-whipping sleeve deck)
  if (featuredNew.length > 0) {
    beats.push({
      key: "recap-first-spins",
      label: "First spins",
      formation: "cascade",
      durationMs: 8800,
      heroAlbum: crateHero,
      initialCrateIndex,
      focusIds: featuredNew.map((a) => a.id),
      foregroundIds: featuredNew.map((a) => a.id),
      audio: crateAudio,
      render: ({ activeAudioSlug, auditionAlbum, openInCrate, selectedCrateIndex, onSelectCrateIndex }) => (
        <CrateFlipDeck
          kicker="First spins"
          title="New to the crate"
          lede={
            newAlbums.length === 1 ? (
              "One pressing got its first full playthrough. Select to inspect its notes."
            ) : (
              <>
                <span className="rc-pointer-copy">
                  {`${plural(newAlbums.length, "pressing")} entered the archive for the first time. Hover or focus any row to whip its sleeve forward.`}
                </span>
                <span className="rc-touch-copy">
                  {`${plural(newAlbums.length, "pressing")} entered the archive for the first time. Tap a row to preview, tap again for notes.`}
                </span>
              </>
            )
          }
          albums={featuredNew}
          initialSelectedIndex={initialCrateIndex}
          selectedIndex={selectedCrateIndex}
          onSelectIndex={onSelectCrateIndex}
          showNewBadge
          activeAudioSlug={activeAudioSlug}
          auditionAlbum={auditionAlbum}
          openInCrate={openInCrate}
        />
      ),
    });
  }

  // Beat 2: Turntable Deck — ALWAYS present on recap (On repeat when relistened, otherwise The peak)
  if (primaryTurntableAlbum) {
    beats.push({
      key: primaryIsRepeat ? "recap-repeat" : "recap-peak",
      label: primaryIsRepeat ? "On repeat" : "The peak",
      formation: "spotlight",
      durationMs: 9200,
      heroAlbum: primaryTurntableAlbum,
      foregroundIds: [primaryTurntableAlbum.id],
      audio: primaryTurntableAudio,
      render: ({ paused, reduced, tonearmCued, onTonearmToggle, rpm, onRpmToggle, openInCrate, onInteractChange, onPlatterHoldChange }) => (
        <TurntableDeck
          badge={primaryIsRepeat ? "On repeat" : peakBadge}
          album={primaryTurntableAlbum}
          note={
            primaryIsRepeat && mostSpun
              ? mostSpun.playCount >= 2
                ? `Pulled back onto the platter ${plural(mostSpun.playCount, "time")}. Lift the tonearm to pause, flip 33 / 45 RPM, or hold to spin.`
                : "Carried the session from start to finish. Lift the tonearm to pause, flip 33 / 45 RPM, or hold to spin."
              : "Highest-rated pressing in this session. Lift the tonearm to pause, flip 33 / 45 RPM, or hold the platter to spin."
          }
          variant={primaryIsRepeat ? "repeat" : "peak"}
          paused={paused}
          reduced={reduced}
          tonearmCued={tonearmCued}
          onTonearmToggle={onTonearmToggle}
          rpm={rpm}
          onRpmToggle={onRpmToggle}
          openInCrate={openInCrate}
          onInteractChange={onInteractChange}
          onPlatterHoldChange={onPlatterHoldChange}
        />
      ),
    });
  }

  // Beat 3: Sonic Bridge (Live pluckable acoustic wave)
  if (hasBridgeBeat) {
    const bridgeGenres = [
      ...(data.topGenre ? [{ id: data.topGenre.id, slug: data.topGenre.slug, name: data.topGenre.name }] : []),
      ...data.archiveSummary.topGenres.filter((g) => g.id !== data.topGenre?.id),
    ].slice(0, 4);

    beats.push({
      key: "recap-thread",
      label: "Sonic bridge",
      formation: "constellation",
      durationMs: 9000,
      heroAlbum: bridgeHero,
      foregroundIds: bridge ? [bridge.from.id, bridge.to.id] : [],
      audio: bridgeAudio,
      render: ({ paused, reduced, activeAudioSlug, auditionAlbum, onSleeveTap, close }) => (
        <SonicBridgeChapter
          kicker="Sonic bridge"
          title={
            data.topGenre
              ? `Mostly ${data.topGenre.name}`
              : data.topArtist
                ? `Led by ${data.topArtist.name}`
                : "Connected by sound"
          }
          lede={
            data.topGenre && data.topArtist
              ? `${plural(data.topGenre.albumCount, "album")} in this genre. ${data.topArtist.name} led the rotation.`
              : data.topGenre
                ? (
                  <>
                    {plural(data.topGenre.albumCount, "album")} from this genre in rotation.{" "}
                    <span className="rc-pointer-copy">Hover either sleeve to hear the link.</span>
                    <span className="rc-touch-copy">Tap a sleeve to preview, tap again for notes.</span>
                  </>
                )
                : (
                  <>
                    Two records from the archive tied together by sound.{" "}
                    <span className="rc-pointer-copy">Hover either sleeve to hear the link or pluck the wave.</span>
                    <span className="rc-touch-copy">Tap a sleeve to preview, tap again for notes, or pluck the wave.</span>
                  </>
                )
          }
          genres={bridgeGenres}
          bridge={bridge}
          linkHref={data.topGenre ? `/?genre=${encodeURIComponent(data.topGenre.slug)}` : "/graph"}
          linkLabel={data.topGenre ? `Browse ${data.topGenre.name}` : "Open similarity graph"}
          paused={paused}
          reduced={reduced}
          activeAudioSlug={activeAudioSlug}
          auditionAlbum={auditionAlbum}
          onSleeveTap={onSleeveTap}
          close={close}
        />
      ),
    });
  }

  // Optional Peak spotlight when On Repeat was shown AND peakAlbum is a distinct record
  if (hasSecondaryPeak && peakAlbum) {
    beats.push({
      key: "recap-peak",
      label: "The peak",
      formation: "spotlight",
      durationMs: 9200,
      heroAlbum: peakAlbum,
      foregroundIds: [peakAlbum.id],
      audio: secondaryPeakAudio,
      render: ({ paused, reduced, tonearmCued, onTonearmToggle, rpm, onRpmToggle, openInCrate, onInteractChange, onPlatterHoldChange }) => (
        <TurntableDeck
          badge={peakBadge}
          album={peakAlbum}
          note="Highest-rated pressing in this session. Lift the tonearm to pause, flip 33 / 45 RPM, or inspect the full review."
          variant="peak"
          paused={paused}
          reduced={reduced}
          tonearmCued={tonearmCued}
          onTonearmToggle={onTonearmToggle}
          rpm={rpm}
          onRpmToggle={onRpmToggle}
          openInCrate={openInCrate}
          onInteractChange={onInteractChange}
          onPlatterHoldChange={onPlatterHoldChange}
        />
      ),
    });
  }

  beats.push(finaleBeat("recap-finale", rackAlbums, finaleAudio));
  return beats;
}
