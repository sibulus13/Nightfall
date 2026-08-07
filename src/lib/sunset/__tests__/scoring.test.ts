import { describe, expect, it } from "vitest";
import { calibrateScore } from "../scoring";

describe("calibrateScore", () => {
  it("is clamped to the 0–1 range", () => {
    expect(calibrateScore(-0.5)).toBe(0);
    expect(calibrateScore(0)).toBe(0);
    expect(calibrateScore(1)).toBe(1);
    expect(calibrateScore(1.4)).toBe(1);
  });

  it("is monotonic — never reorders two skies", () => {
    let prev = -1;
    for (let x = 0; x <= 1.0001; x += 0.01) {
      const y = calibrateScore(Math.min(1, x));
      expect(y).toBeGreaterThanOrEqual(prev);
      prev = y;
    }
  });

  it("stretches the crowded dry-day band far more than it started", () => {
    // Raw 0.66–0.88 is where almost every clear evening lands.
    const spreadBefore = 0.88 - 0.66;
    const spreadAfter = calibrateScore(0.88) - calibrateScore(0.66);
    // Should open the band up by at least ~2x.
    expect(spreadAfter).toBeGreaterThan(spreadBefore * 2);
  });

  it("keeps a glorious sky high and a bland clear sky mid-low", () => {
    expect(calibrateScore(0.9)).toBeGreaterThan(0.9);
    // A bland, low-cloud-texture but otherwise clear day (~0.66 raw) should no
    // longer masquerade as a strong 80+.
    expect(calibrateScore(0.66)).toBeLessThan(0.5);
  });
});
