/**
 * Weight for a queued album by popularity rank (0 = most popular). Pure, so the server picker
 * and the graph's "near selection" picker share one curve: focus 0 favors deep cuts, 50 is flat, 100 favors hits.
 *
 * Optional `trackSpread` (0..1, peak minus median/min normalized track popularity) refines the curve:
 * - At focus > 50 (Popular): gently rewards standout/hit-bearing records.
 * - At focus < 50 (Deep cuts): gently favors consistently low-key albums over 1-viral-single records.
 * - At focus === 50 (Balanced): always 1.
 */
export function popularityWeight(rank: number, total: number, focus: number, trackSpread?: number | null) {
  const popularity = total > 1 ? 1 - 2 * rank / (total - 1) : 0;
  const direction = (focus - 50) / 25;
  const spreadAdjust = trackSpread != null && Number.isFinite(trackSpread)
    ? Math.max(0, Math.min(1, trackSpread)) * 0.25 * direction
    : 0;
  return Math.exp(popularity * direction + spreadAdjust);
}

export function popularityFocusLabel(focus: number) {
  return focus < 34 ? "Deep cuts" : focus > 66 ? "Popular" : "Balanced";
}

export type PopularitySignals = {
  lastfmPct: number | null;
  deezerPct: number | null;
  trackMedianPct: number | null;
  trackPeakPct: number | null;
};

/**
 * Blend normalized (0..1) Last.fm, Deezer, and track-level popularity signals:
 * - Album-level: 50/50 Last.fm + Deezer when both exist, graceful fallback to whichever exists.
 * - Track-level: 60% median + 40% peak track popularity when present.
 * - Final score: 75% album-level + 25% track-level when both exist, otherwise whichever exists.
 */
export function combinePopularityScore(signals: PopularitySignals): number | null {
  const albumScore = signals.lastfmPct !== null && signals.deezerPct !== null
    ? 0.5 * signals.lastfmPct + 0.5 * signals.deezerPct
    : (signals.lastfmPct ?? signals.deezerPct);
  const trackScore = signals.trackMedianPct !== null && signals.trackPeakPct !== null
    ? 0.6 * signals.trackMedianPct + 0.4 * signals.trackPeakPct
    : (signals.trackMedianPct ?? signals.trackPeakPct);
  if (albumScore !== null && trackScore !== null) return 0.75 * albumScore + 0.25 * trackScore;
  return albumScore ?? trackScore;
}
