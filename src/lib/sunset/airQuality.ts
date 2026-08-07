import { type Prediction } from "~/lib/sunset/type";

/**
 * Air-quality interpretation and sunset recommendations.
 *
 * Two deliberately separated concerns:
 *   1. Air quality has a DUAL role — PM2.5/AOD are *causal for colour* (the
 *      "pollution paradox": moderate fine aerosol reddens the sky), while the
 *      AQI number is a *health/communication* value. We surface both, but never
 *      conflate "will the sunset be vivid" with "is the air safe to breathe".
 *   2. Recommendations translate the numeric factor scores into a plain-language
 *      driver / limiter / tip so the card explains *why*, not just *how much*.
 */

// --- US AQI categories (EPA breakpoints) -------------------------------------

export type AqiCategory = {
  label: string;
  /** Tailwind-friendly hex; mirrors EPA colour coding but softened for the UI. */
  color: string;
  /** True once the AQI warrants a health note on the card. */
  unhealthy: boolean;
};

export function getAqiCategory(aqi: number): AqiCategory {
  if (aqi <= 50) return { label: "Good", color: "#3fa26b", unhealthy: false };
  if (aqi <= 100) return { label: "Moderate", color: "#d9a441", unhealthy: false };
  if (aqi <= 150)
    return { label: "Unhealthy (sensitive)", color: "#e07a3f", unhealthy: true };
  if (aqi <= 200) return { label: "Unhealthy", color: "#d1495b", unhealthy: true };
  if (aqi <= 300)
    return { label: "Very unhealthy", color: "#8b5cf6", unhealthy: true };
  return { label: "Hazardous", color: "#7c2d12", unhealthy: true };
}

// --- Effect of aerosol load on sunset colour (the pollution paradox) ----------

export type ColourEffect = "clean" | "enhancing" | "hazy" | "muted";

export type AirQualitySummary = {
  aqi: number;
  category: AqiCategory;
  pm2_5: number;
  pm10: number;
  effect: ColourEffect;
  /** One-line, colour-oriented read of what the aerosol load does tonight. */
  effectLabel: string;
  /** Present only when AQI is elevated — a health caveat, not a colour note. */
  healthCaveat: string | null;
};

/**
 * Bands mirror the scoring model's `aerosolEnhancementScore` (peak enhancement
 * 12–25 µg/m³ PM2.5) so the card's verbal read never contradicts the number
 * driving the score.
 */
export function getAirQuality(prediction: Prediction): AirQualitySummary {
  const pm2_5 = prediction.pm2_5;
  const pm10 = prediction.pm10;
  const aqi = Math.round(prediction.us_aqi);
  const category = getAqiCategory(aqi);

  let effect: ColourEffect;
  let effectLabel: string;
  if (pm2_5 < 8) {
    effect = "clean";
    effectLabel = "Clean air — crisp, true colours (less fiery)";
  } else if (pm2_5 < 35) {
    effect = "enhancing";
    effectLabel = "Ideal aerosol — deeper reds and oranges";
  } else if (pm2_5 < 75) {
    effect = "hazy";
    effectLabel = "Hazy — vivid hues but softer contrast";
  } else {
    effect = "muted";
    effectLabel = "Heavy haze — colours dulled by particulates";
  }

  // Coarse particles (dust, sea salt) scatter neutrally and cut contrast; a
  // high PM10-to-PM2.5 ratio means the haze is dust-driven, which flattens
  // colour more than fine smoke does.
  if (pm10 > 100 && pm10 > pm2_5 * 3) {
    effect = "hazy";
    effectLabel = "Coarse dust haze — expect a paler, washed sky";
  }

  const healthCaveat = category.unhealthy
    ? `Air quality is ${category.label.toLowerCase()} — sensitive groups should limit time outside.`
    : null;

  return { aqi, category, pm2_5, pm10, effect, effectLabel, healthCaveat };
}

// --- Recommendations ---------------------------------------------------------

type FactorRead = { key: string; label: string; score: number; phrase: string };

export type SunsetRecommendation = {
  headline: string;
  /** The strongest positive factor, phrased for a viewer. Null if nothing shines. */
  driver: string | null;
  /** The single biggest thing holding the sunset back. Null if all-clear. */
  limiter: string | null;
  /** Actionable, photography-oriented tip. */
  tip: string;
};

const DRIVER_PHRASES: Record<string, string> = {
  cloudCoverage: "well-placed high & mid cloud to catch the light",
  visibility: "crystal-clear air to the horizon",
  humidity: "dry air keeping colours saturated",
  pressure: "stable high pressure holding the sky clean",
  particulate: "just enough aerosol to deepen the reds",
  wind: "a light breeze keeping haze from settling",
  temperature: "mild air with good atmospheric transmission",
};

const LIMITER_PHRASES: Record<string, string> = {
  cloudCoverage: "low overcast likely to flatten the light",
  visibility: "haze or fog cutting the distance",
  humidity: "muggy air muting the colours",
  pressure: "an unsettled low-pressure system moving through",
  particulate: "aerosol load outside the sweet spot",
  wind: "strong wind stirring up haze",
  temperature: "extreme temperature degrading clarity",
};

export function getSunsetRecommendation(
  prediction: Prediction,
): SunsetRecommendation {
  const s = prediction.scores;
  const factors: FactorRead[] = [
    { key: "cloudCoverage", label: "Cloud", score: s.cloudCoverage, phrase: "" },
    { key: "visibility", label: "Visibility", score: s.visibility, phrase: "" },
    { key: "humidity", label: "Humidity", score: s.humidity, phrase: "" },
    { key: "pressure", label: "Pressure", score: s.pressure, phrase: "" },
    { key: "particulate", label: "Air", score: s.particulate, phrase: "" },
    { key: "wind", label: "Wind", score: s.wind, phrase: "" },
    { key: "temperature", label: "Temp", score: s.temperature, phrase: "" },
  ];

  const best = factors.reduce((a, b) => (b.score > a.score ? b : a));
  const worst = factors.reduce((a, b) => (b.score < a.score ? b : a));

  // Precipitation is a multiplicative gate, not a weighted factor — when it
  // bites it dominates everything, so it overrides the weakest weighted factor
  // as the headline limiter.
  const rainGates = s.precipitation < 70;
  const driver = best.score >= 70 ? (DRIVER_PHRASES[best.key] ?? null) : null;
  const limiter = rainGates
    ? `a ${100 - prediction.scores.precipitation}% rain risk washing it out`
    : worst.score < 55
      ? (LIMITER_PHRASES[worst.key] ?? null)
      : null;

  const headline = getHeadline(prediction.score, rainGates);
  const tip = getTip(prediction, best, rainGates);

  return { headline, driver, limiter, tip };
}

function getHeadline(score: number, rainGates: boolean): string {
  if (rainGates && score < 42) return "Rain likely — probably a wash tonight";
  if (score >= 78) return "Prime conditions — clear your evening";
  if (score >= 60) return "Promising sky — worth heading out";
  if (score >= 42) return "Mixed signals — could break either way";
  return "Muted outlook — keep expectations low";
}

function getTip(
  prediction: Prediction,
  best: FactorRead,
  rainGates: boolean,
): string {
  if (rainGates) {
    return "Watch the radar — a post-front clearing can flip this fast.";
  }
  if (best.key === "cloudCoverage" && prediction.score >= 60) {
    return "Great texture aloft — shoot the 20 min after sunset for the afterglow.";
  }
  if (prediction.pm2_5 >= 12 && prediction.pm2_5 < 35 && prediction.score >= 55) {
    return "Aerosol is in the sweet spot — expect rich reds; frame a clean horizon.";
  }
  if (prediction.score >= 60) {
    return "Arrive by golden hour and stay through civil twilight for the best colour.";
  }
  return "If you go, favour a wide horizon — the best colour may be brief.";
}
