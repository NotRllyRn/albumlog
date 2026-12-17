export type NetworkInfo = {
  saveData?: boolean;
  effectiveType?: string;
  downlink?: number;
  rtt?: number;
};

export type NavigationSample = {
  requestStart?: number;
  responseEnd?: number;
  transferSize?: number;
};

export const MIN_3D_DOWNLINK_MBPS = 2.5;
export const MAX_3D_RTT_MS = 250;
export const MAX_3D_DOC_RESPONSE_MS = 900;

/**
 * Decides whether the browser connection is fast enough to auto-load the 3D tabby-cat
 * turntable after first paint, or whether to keep the lightweight vinyl + sleeve view.
 * Works across Chromium (Network Information API) and Safari/Firefox (Navigation Timing fallback).
 */
export function shouldAutoLoad3D({
  connection,
  navigation,
  reducedMotion = false,
}: {
  connection?: NetworkInfo | null;
  navigation?: NavigationSample | null;
  reducedMotion?: boolean;
}): boolean {
  if (connection?.saveData || reducedMotion) return false;

  if (connection) {
    const { effectiveType, downlink, rtt } = connection;
    if (effectiveType && effectiveType !== "4g") return false;
    if (typeof downlink === "number" && downlink > 0 && downlink < MIN_3D_DOWNLINK_MBPS) return false;
    if (typeof rtt === "number" && rtt > MAX_3D_RTT_MS) return false;
  }

  if (
    navigation &&
    typeof navigation.requestStart === "number" &&
    typeof navigation.responseEnd === "number" &&
    navigation.requestStart > 0 &&
    navigation.responseEnd > navigation.requestStart &&
    navigation.transferSize !== 0
  ) {
    if (navigation.responseEnd - navigation.requestStart > MAX_3D_DOC_RESPONSE_MS) return false;
  }

  return true;
}

export function shouldAutoLoad3DFromBrowser(): boolean {
  if (typeof window === "undefined") return false;
  const nav = navigator as Navigator & { connection?: NetworkInfo };
  const entry = typeof performance !== "undefined" && typeof performance.getEntriesByType === "function"
    ? (performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined)
    : undefined;
  const reducedMotion = typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  return shouldAutoLoad3D({
    connection: nav.connection ?? null,
    navigation: entry
      ? {
          requestStart: entry.requestStart,
          responseEnd: entry.responseEnd,
          transferSize: entry.transferSize,
        }
      : null,
    reducedMotion,
  });
}
