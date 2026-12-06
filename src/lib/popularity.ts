/**
 * Weight for a queued album by popularity rank (0 = most played). Pure, so the server picker
 * and the graph's "near selection" picker share one curve: focus 0 favors deep cuts, 50 is flat, 100 favors hits.
 */
export function popularityWeight(rank: number, total: number, focus: number) {
  const popularity = total > 1 ? 1 - 2 * rank / (total - 1) : 0;
  return Math.exp(popularity * (focus - 50) / 25);
}

export function popularityFocusLabel(focus: number) {
  return focus < 34 ? "Deep cuts" : focus > 66 ? "Popular" : "Balanced";
}
