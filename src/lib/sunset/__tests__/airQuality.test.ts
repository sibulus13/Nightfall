import { describe, expect, it } from "vitest";
import {
  getAirQuality,
  getAqiCategory,
  getSunsetRecommendation,
} from "../airQuality";
import { type Prediction } from "../type";

// Minimal prediction factory — only the fields the air-quality/recommendation
// helpers read need real values; the rest are filled with neutral defaults.
function makePrediction(overrides: Partial<Prediction> = {}): Prediction {
  const scores = {
    score: 70,
    cloudCoverage: 85,
    visibility: 90,
    humidity: 70,
    pressure: 88,
    particulate: 80,
    wind: 95,
    temperature: 90,
    precipitation: 100,
    stability: 80,
    uv: 90,
    aerosolOpticalDepth: 80,
    ozone: 80,
    nitrogenDioxide: 80,
    confidence: 8,
    ...(overrides.scores ?? {}),
  };
  return {
    score: 70,
    golden_hour: { start: "", end: "" },
    weather_code: 0,
    sunset_time: "2026-08-06T20:00",
    cloud_cover: 40,
    cloud_cover_low: 10,
    cloud_cover_mid: 30,
    cloud_cover_high: 40,
    visibility: 24000,
    humidity: 55,
    surface_pressure: 1018,
    temperature_2m: 20,
    dew_point_2m: 10,
    wind_speed_10m: 8,
    wind_direction_10m: 270,
    precipitation_probability: 5,
    cape: 0,
    cin: 0,
    uv_index: 4,
    uv_index_clear_sky: 5,
    pm10: 15,
    pm2_5: 8,
    us_aqi: 40,
    aerosol_optical_depth: 0.2,
    ozone: 50,
    nitrogen_dioxide: 15,
    ...overrides,
    scores,
  };
}

describe("getAqiCategory", () => {
  it("maps US AQI breakpoints to categories", () => {
    expect(getAqiCategory(30).label).toBe("Good");
    expect(getAqiCategory(75).label).toBe("Moderate");
    expect(getAqiCategory(120).unhealthy).toBe(true);
    expect(getAqiCategory(350).label).toBe("Hazardous");
  });
});

describe("getAirQuality", () => {
  it("reads clean air as crisp/less-fiery with no health caveat", () => {
    const aq = getAirQuality(makePrediction({ pm2_5: 4, us_aqi: 20 }));
    expect(aq.effect).toBe("clean");
    expect(aq.healthCaveat).toBeNull();
  });

  it("flags the pollution-paradox sweet spot as enhancing", () => {
    const aq = getAirQuality(makePrediction({ pm2_5: 20, us_aqi: 68 }));
    expect(aq.effect).toBe("enhancing");
  });

  it("attaches a health caveat once AQI is unhealthy", () => {
    const aq = getAirQuality(makePrediction({ pm2_5: 90, us_aqi: 165 }));
    expect(aq.effect).toBe("muted");
    expect(aq.healthCaveat).toContain("sensitive groups");
  });

  it("detects a coarse dust-driven haze from the PM10:PM2.5 ratio", () => {
    const aq = getAirQuality(makePrediction({ pm2_5: 20, pm10: 120 }));
    expect(aq.effect).toBe("hazy");
    expect(aq.effectLabel).toMatch(/dust/i);
  });
});

describe("getSunsetRecommendation", () => {
  it("names the rain gate as the limiter when precipitation bites", () => {
    const rec = getSunsetRecommendation(
      makePrediction({
        score: 30,
        precipitation_probability: 80,
        scores: { precipitation: 20 } as Prediction["scores"],
      }),
    );
    expect(rec.limiter).toMatch(/rain/i);
    expect(rec.tip).toMatch(/radar/i);
  });

  it("surfaces the strongest factor as the driver on a good day", () => {
    const rec = getSunsetRecommendation(
      makePrediction({
        score: 82,
        scores: {
          cloudCoverage: 96,
          visibility: 80,
          humidity: 70,
          pressure: 80,
          particulate: 75,
          wind: 90,
          temperature: 85,
          precipitation: 100,
        } as Prediction["scores"],
      }),
    );
    expect(rec.driver).not.toBeNull();
    expect(rec.headline).toMatch(/prime|promising/i);
  });
});
