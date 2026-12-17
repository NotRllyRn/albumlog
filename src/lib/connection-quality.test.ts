import { describe, expect, it } from "vitest";

import { shouldAutoLoad3D } from "@/lib/connection-quality";

describe("shouldAutoLoad3D", () => {
  it("auto-loads on fast 4G/broadband connections", () => {
    expect(shouldAutoLoad3D({
      connection: { saveData: false, effectiveType: "4g", downlink: 10, rtt: 50 },
      navigation: { requestStart: 10, responseEnd: 120, transferSize: 19_000 },
    })).toBe(true);
  });

  it("stays on vinyl when Save-Data or reduced motion is enabled", () => {
    expect(shouldAutoLoad3D({
      connection: { saveData: true, effectiveType: "4g", downlink: 10, rtt: 30 },
    })).toBe(false);
    expect(shouldAutoLoad3D({
      connection: { saveData: false, effectiveType: "4g", downlink: 10, rtt: 30 },
      reducedMotion: true,
    })).toBe(false);
  });

  it("stays on vinyl on slow-2g, 2g, 3g, low downlink, or high RTT", () => {
    expect(shouldAutoLoad3D({ connection: { effectiveType: "3g", downlink: 5, rtt: 80 } })).toBe(false);
    expect(shouldAutoLoad3D({ connection: { effectiveType: "2g" } })).toBe(false);
    expect(shouldAutoLoad3D({ connection: { effectiveType: "slow-2g" } })).toBe(false);
    expect(shouldAutoLoad3D({ connection: { effectiveType: "4g", downlink: 1.5, rtt: 80 } })).toBe(false);
    expect(shouldAutoLoad3D({ connection: { effectiveType: "4g", downlink: 8, rtt: 350 } })).toBe(false);
  });

  it("uses Navigation Timing fallback when navigator.connection is unavailable (Safari/Firefox)", () => {
    expect(shouldAutoLoad3D({
      connection: null,
      navigation: { requestStart: 20, responseEnd: 260, transferSize: 19_000 },
    })).toBe(true);
    expect(shouldAutoLoad3D({
      connection: null,
      navigation: { requestStart: 20, responseEnd: 1450, transferSize: 19_000 },
    })).toBe(false);
    // Cached 0-byte navigation should not be misclassified as slow.
    expect(shouldAutoLoad3D({
      connection: null,
      navigation: { requestStart: 20, responseEnd: 2000, transferSize: 0 },
    })).toBe(true);
  });
});
