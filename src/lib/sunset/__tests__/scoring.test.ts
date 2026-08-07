import { describe, expect, it } from "vitest";
import { calibrateScore, calculateSunsetScore } from "../scoring";
import { type PredictionData } from "../type";

// A textured-cloud, clear-horizon, dry evening — everything favourable EXCEPT
// air, which each test overrides so we isolate the air-quality contribution.
function goodSky(overrides: Partial<PredictionData> = {}): PredictionData {
  return {
    golden_hour: { start: "", end: "" },
    daylight_duration: 50000,
    sunset_start_hourly_index: 0,
    sunset_end_hourly_index: 1,
    sunset_window: { start: "", end: "" },
    sunset: "2026-08-06T20:00",
    cloud_cover: 45,
    cloud_cover_low: 8,
    cloud_cover_mid: 35,
    cloud_cover_high: 45,
    visibility: 26000,
    humidity: 45,
    surface_pressure: 1020,
    weather_code: 0,
    temperature_2m: 20,
    dew_point_2m: 8,
    wind_speed_10m: 8,
    wind_direction_10m: 270,
    precipitation_probability: 3,
    cape: 0,
    cin: 0,
    uv_index: 4,
    uv_index_clear_sky: 5,
    pm10: 15,
    pm2_5: 18,
    us_aqi: 55,
    aerosol_optical_depth: 0.25,
    ozone: 50,
    nitrogen_dioxide: 15,
    ...overrides,
  };
}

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

describe("air quality contributes to the composite score", () => {
  it("rewards the pollution-paradox sweet spot over both clean and smoky air", () => {
    const sweet = calculateSunsetScore(
      goodSky({ pm2_5: 18, aerosol_optical_depth: 0.25, us_aqi: 55 }),
    ).score;
    const clean = calculateSunsetScore(
      goodSky({ pm2_5: 3, aerosol_optical_depth: 0.03, us_aqi: 15 }),
    ).score;
    const smoky = calculateSunsetScore(
      goodSky({ pm2_5: 180, pm10: 220, aerosol_optical_depth: 1.3, us_aqi: 260 }),
    ).score;

    // Same sky, air is the only difference: the sweet spot must beat clean air,
    // and heavy smoke must be dragged down hard.
    expect(sweet).toBeGreaterThan(clean);
    expect(sweet).toBeGreaterThan(smoky + 15);
  });

  it("moves the top-line score by a meaningful margin (air is weighted, not cosmetic)", () => {
    const best = calculateSunsetScore(
      goodSky({ pm2_5: 18, aerosol_optical_depth: 0.25 }),
    ).score;
    const worst = calculateSunsetScore(
      goodSky({ pm2_5: 250, pm10: 320, aerosol_optical_depth: 1.5, us_aqi: 350 }),
    ).score;
    expect(best - worst).toBeGreaterThan(10);
  });
});
