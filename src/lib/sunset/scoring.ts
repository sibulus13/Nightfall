import { type PredictionData, type Prediction, type ScoreStats } from "~/lib/sunset/type";

/**
 * Weighted additive scoring (7 factors, weights sum to 1.0) with a single
 * multiplicative precipitation blocker.
 *
 * Weights follow the physics of a vivid sunset: a CANVAS (cloud structure) lit
 * through a clean TRANSMISSION path (air/aerosol, humidity, visibility). Those
 * four are the causal core (84%); pressure/wind/temperature are secondary
 * proxies (16%) that mostly act through the core, so they are weighted low to
 * keep them from flattening the score.
 *
 * Factor weights (v2):
 *   cloud quality        38%   ← canvas
 *   air quality/aerosol  20%   ← transmission + the "pollution paradox" colour
 *   humidity             13%   ← transmission
 *   visibility           13%   ← transmission
 *   pressure              8%   ← proxy
 *   wind                  4%   ← proxy
 *   temperature           4%   ← proxy
 *
 * Stability, UV, AOD, ozone and NO2 are diagnostic-only.
 *
 * The weighted sum is then passed through `calibrateScore` (a monotonic
 * contrast stretch) before rounding, because the raw sum collapses into a
 * narrow ~0.66–0.90 band on ordinary days. Per-factor scores in the returned
 * object stay uncalibrated (they report absolute factor quality); only the
 * top-line `score` is stretched to restore discrimination.
 */
export function calculateSunsetScore(prediction: PredictionData) {
  const cCScore = cloudQualityScore(prediction);
  const vsScore = visibilityScore(prediction);
  const hScore  = humidityScore(prediction);
  const pScore  = pressureScore(prediction);
  const aScore  = airQualityScore(prediction);
  const wScore  = windScore(prediction);
  const tScore  = temperatureScore(prediction);

  const baseScore =
    cCScore * 0.38 +
    aScore  * 0.20 +
    hScore  * 0.13 +
    vsScore * 0.13 +
    pScore  * 0.08 +
    wScore  * 0.04 +
    tScore  * 0.04;

  const precipBlock = precipitationBlocker(prediction);
  const gatedScore  = Math.max(0.01, Math.min(1.0, baseScore * precipBlock));

  // Contrast-stretch calibration. Six of the seven factors (visibility, wind,
  // temperature, pressure, humidity, aerosol) sit near their ceiling on an
  // ordinary dry day, so the raw weighted sum collapses into a narrow ~0.66–0.90
  // band — every clear evening reads "~80" and the score stops discriminating.
  // We remap that dense operating band across the full 0–1 range so a genuinely
  // glorious sky (textured cloud + clean horizon) reaches the 90s while a bland
  // cloudless sky settles into the 40s. Monotonic, so ranking is preserved.
  const finalScore  = calibrateScore(gatedScore);

  const sScore   = stabilityScore(prediction);
  const uScore   = uvScore(prediction);
  const aodScore = aerosolOpticalDepthScore(prediction);
  const o3Score  = ozoneScore(prediction);
  const no2Score = nitrogenDioxideScore(prediction);

  // Std dev of the 7 weighted factor scores (0–100). High spread = mixed signals = wide ± band.
  const factorValues = [cCScore, vsScore, hScore, pScore, aScore, wScore, tScore].map(s => s * 100);
  const factorMean = factorValues.reduce((a, b) => a + b, 0) / factorValues.length;
  const factorVariance = factorValues.reduce((a, b) => a + (b - factorMean) ** 2, 0) / factorValues.length;
  const confidence = Math.round(Math.sqrt(factorVariance));

  return {
    score:               Math.round(finalScore  * 100),
    cloudCoverage:       Math.round(cCScore     * 100),
    visibility:          Math.round(vsScore     * 100),
    humidity:            Math.round(hScore      * 100),
    pressure:            Math.round(pScore      * 100),
    particulate:         Math.round(aScore      * 100),
    wind:                Math.round(wScore      * 100),
    temperature:         Math.round(tScore      * 100),
    precipitation:       Math.round(precipBlock * 100),
    stability:           Math.round(sScore      * 100),
    uv:                  Math.round(uScore      * 100),
    aerosolOpticalDepth: Math.round(aodScore    * 100),
    ozone:               Math.round(o3Score     * 100),
    nitrogenDioxide:     Math.round(no2Score    * 100),
    confidence,
  };
}

// High pressure (≥1025 hPa) = stable anticyclone → 1.0. Deep lows (<970 hPa) → 0.25–0.35.
function pressureScore(prediction: PredictionData): number {
  const p = prediction.surface_pressure;
  if (p >= 1025) return 1.0;
  if (p >= 1013) return 0.90 + ((p - 1013) / 12) * 0.10;
  if (p >= 1000) return 0.75 + ((p - 1000) / 13) * 0.15;
  if (p >= 990)  return 0.60 + ((p - 990)  / 10) * 0.15;
  if (p >= 980)  return 0.45 + ((p - 980)  / 10) * 0.15;
  if (p >= 970)  return 0.35 + ((p - 970)  / 10) * 0.10;
  return Math.max(0.25, 0.35 - (970 - p) * 0.01);
}

// Composite air-quality / aerosol factor — the physical link between airborne
// particulates and sunset colour. Combines four signals:
//   1. PM2.5 fine-aerosol colour curve (the "pollution paradox")
//   2. Aerosol optical depth — the most direct predictor of reddening
//   3. PM10 coarse-dust penalty (neutral, contrast-flattening haze)
//   4. US AQI extreme penalty (only at hazardous levels, to avoid double-count)
function airQualityScore(prediction: PredictionData): number {
  const pm2_5 = prediction.pm2_5;
  const pm10  = prediction.pm10;
  const aod   = prediction.aerosol_optical_depth;
  const aqi   = prediction.us_aqi;

  // (1) Fine-aerosol colour curve. Peak enhancement 12–25 µg/m³; very clean air
  // still scores 0.80 (crisp, if less fiery); heavy smoke collapses it.
  let pm25Color: number;
  if (pm2_5 < 3)        pm25Color = 0.80;
  else if (pm2_5 < 12)  pm25Color = 0.80 + ((pm2_5 - 3)  / 9)  * 0.15;
  else if (pm2_5 < 25)  pm25Color = 0.95 + ((pm2_5 - 12) / 13) * 0.05;
  else if (pm2_5 < 50)  pm25Color = 1.00 - ((pm2_5 - 25) / 25) * 0.20;
  else if (pm2_5 < 75)  pm25Color = 0.80 - ((pm2_5 - 50) / 25) * 0.25;
  else if (pm2_5 < 150) pm25Color = 0.55 - ((pm2_5 - 75) / 75) * 0.25;
  else                  pm25Color = 0.30;

  // (2) Aerosol optical depth. A moderate column (0.15–0.35) reddens light while
  // still transmitting it; a thick column (>0.8) dims and greys the sky.
  let aodScore: number;
  if (aod < 0.05)      aodScore = 0.80;
  else if (aod < 0.15) aodScore = 0.80 + ((aod - 0.05) / 0.10) * 0.12;
  else if (aod < 0.35) aodScore = 0.92 + ((aod - 0.15) / 0.20) * 0.08;
  else if (aod < 0.55) aodScore = 1.00 - ((aod - 0.35) / 0.20) * 0.15;
  else if (aod < 0.80) aodScore = 0.85 - ((aod - 0.55) / 0.25) * 0.25;
  else if (aod < 1.20) aodScore = 0.60 - ((aod - 0.80) / 0.40) * 0.20;
  else                 aodScore = 0.40;

  // Fine-aerosol colour and column reddening are two halves of one story.
  let score = pm25Color * 0.5 + aodScore * 0.5;

  // (3) Coarse-dust penalty — high PM10:PM2.5 ratio is neutral dust, not
  // colour-enhancing fine smoke, and flattens contrast.
  if (pm10 > 100 && pm10 > pm2_5 * 3) score *= 0.85;

  // (4) Hazardous-AQI penalty. The pollutants already live in PM2.5/AOD above,
  // so AQI only adds a small extra bite at genuinely dangerous levels.
  if (aqi > 300)      score *= 0.75;
  else if (aqi > 200) score *= 0.88;

  return Math.max(0.20, Math.min(1.0, score));
}

// High humidity scatters light via water vapour and aerosol nucleation, muting colours.
function humidityScore(prediction: PredictionData): number {
  const h = prediction.humidity;
  if (h >= 90) return 0.35;
  if (h >= 80) return 0.48 - ((h - 80) / 10) * 0.13;
  if (h >= 65) return 0.65 - ((h - 65) / 15) * 0.17;
  if (h >= 50) return 0.80 - ((h - 50) / 15) * 0.15;
  if (h >= 35) return 0.90 - ((h - 35) / 15) * 0.10;
  if (h >= 20) return 1.00 - ((h - 20) / 15) * 0.10;
  return 1.0;
}

// Dense fog (<1 km) = 0.15; >30 km crystal-clear = 1.0.
function visibilityScore(prediction: PredictionData): number {
  const vis = prediction.visibility;
  if (vis < 1000)  return 0.15;
  if (vis < 3000)  return 0.15 + ((vis - 1000)  / 2000)  * 0.20;
  if (vis < 7000)  return 0.35 + ((vis - 3000)  / 4000)  * 0.25;
  if (vis < 12000) return 0.60 + ((vis - 7000)  / 5000)  * 0.18;
  if (vis < 20000) return 0.78 + ((vis - 12000) / 8000)  * 0.12;
  if (vis < 30000) return 0.90 + ((vis - 20000) / 10000) * 0.10;
  return 1.0;
}

// Clear sky → ~0.69. Optimal (high ≈ 50%, mid ≈ 30%, low < 15%) → ~1.0.
// Heavy low overcast (low > 85%) → <0.10.
function cloudQualityScore(prediction: PredictionData): number {
  const low  = prediction.cloud_cover_low;
  const mid  = prediction.cloud_cover_mid;
  const high = prediction.cloud_cover_high;

  let lowPenalty: number;
  if (low <= 15)      lowPenalty = 1.0;
  else if (low <= 35) lowPenalty = 1.00 - ((low - 15) / 20) * 0.25;
  else if (low <= 60) lowPenalty = 0.75 - ((low - 35) / 25) * 0.40;
  else if (low <= 85) lowPenalty = 0.35 - ((low - 60) / 25) * 0.23;
  else                lowPenalty = Math.max(0.05, 0.12 - (low - 85) * 0.007);

  let midBonus: number;
  if (mid < 5)       midBonus = 0.70;
  else if (mid < 25) midBonus = 0.70 + ((mid - 5)  / 20) * 0.22;
  else if (mid < 50) midBonus = 0.92 + ((mid - 25) / 25) * 0.08;
  else if (mid < 75) midBonus = 1.00 - ((mid - 50) / 25) * 0.12;
  else               midBonus = Math.max(0.72, 0.88 - (mid - 75) * 0.006);

  let highBonus: number;
  if (high < 5)       highBonus = 0.68;
  else if (high < 20) highBonus = 0.68 + ((high - 5)  / 15) * 0.20;
  else if (high < 55) highBonus = 0.88 + ((high - 20) / 35) * 0.12;
  else if (high < 80) highBonus = 1.00 - ((high - 55) / 25) * 0.10;
  else                highBonus = Math.max(0.78, 0.90 - (high - 80) * 0.006);

  const textureScore     = midBonus * 0.40 + highBonus * 0.60;
  const interactionBonus = (mid > 20 && high > 20 && low < 25) ? 1.05 : 1.0;

  return Math.max(0.05, Math.min(1.0, textureScore * lowPenalty * interactionBonus));
}

// Light breeze (5–15 km/h) is optimal. Calm (<5) rates 0.95: stagnant air accumulates haze.
function windScore(prediction: PredictionData): number {
  const ws = prediction.wind_speed_10m;
  if (ws < 5)  return 0.95;
  if (ws < 15) return 1.00;
  if (ws < 25) return 1.00 - ((ws - 15) / 10) * 0.12;
  if (ws < 35) return 0.88 - ((ws - 25) / 10) * 0.18;
  if (ws < 50) return 0.70 - ((ws - 35) / 15) * 0.22;
  return Math.max(0.38, 0.48 - (ws - 50) * 0.01);
}

// Optimal 10–25 °C; extreme cold or heat both degrade atmospheric transmission.
function temperatureScore(prediction: PredictionData): number {
  const temp = prediction.temperature_2m;
  if (temp < -10) return 0.65;
  if (temp < 0)   return 0.65 + ((temp + 10) / 10) * 0.15;
  if (temp < 10)  return 0.80 + (temp         / 10) * 0.15;
  if (temp < 25)  return 0.95 + ((temp - 10)  / 15) * 0.05;
  if (temp < 35)  return 1.00 - ((temp - 25)  / 10) * 0.12;
  if (temp < 45)  return 0.88 - ((temp - 35)  / 10) * 0.18;
  return Math.max(0.55, 0.70 - (temp - 45) * 0.015);
}

// Applied multiplicatively — a near-certain rain forecast drives score toward zero.
function precipitationBlocker(prediction: PredictionData): number {
  const prob = prediction.precipitation_probability;
  if (prob < 10) return 1.00;
  if (prob < 25) return 1.00 - ((prob - 10) / 15) * 0.12;
  if (prob < 50) return 0.88 - ((prob - 25) / 25) * 0.28;
  if (prob < 70) return 0.60 - ((prob - 50) / 20) * 0.25;
  if (prob < 90) return 0.35 - ((prob - 70) / 20) * 0.20;
  return Math.max(0.05, 0.15 - (prob - 90) * 0.01);
}

// Piecewise-linear remap of the raw gated score (x) to a displayed score (y).
// Anchors are chosen so the crowded 0.66–0.88 region — where almost every dry
// forecast lands — is stretched to span 0.42–0.90, roughly 2.5x the contrast,
// while the tails (rain-gated lows, near-perfect skies) keep their meaning.
const CALIBRATION_ANCHORS: ReadonlyArray<readonly [number, number]> = [
  [0.0, 0.0],
  [0.4, 0.08],
  [0.5, 0.18],
  [0.6, 0.32],
  [0.66, 0.42],
  [0.72, 0.55],
  [0.8, 0.76],
  [0.88, 0.9],
  [1.0, 1.0],
];

export function calibrateScore(raw: number): number {
  const x = Math.max(0, Math.min(1, raw));
  for (let i = 1; i < CALIBRATION_ANCHORS.length; i++) {
    const [x0, y0] = CALIBRATION_ANCHORS[i - 1]!;
    const [x1, y1] = CALIBRATION_ANCHORS[i]!;
    if (x <= x1) {
      const t = x1 === x0 ? 0 : (x - x0) / (x1 - x0);
      return y0 + t * (y1 - y0);
    }
  }
  return 1;
}

export function aggregateScores(predictions: Prediction[]): ScoreStats {
  if (predictions.length === 0) return { mean: 0, std: 0, min: 0, max: 0, count: 0 };
  const scores = predictions.map((p) => p.score);
  const mean = scores.reduce((a, b) => a + b, 0) / scores.length;
  const variance = scores.reduce((a, b) => a + (b - mean) ** 2, 0) / scores.length;
  return {
    mean: Math.round(mean),
    std: Math.round(Math.sqrt(variance)),
    min: Math.min(...scores),
    max: Math.max(...scores),
    count: scores.length,
  };
}

// --- Diagnostic only (not included in main score) ---

function stabilityScore(prediction: PredictionData): number {
  const cape = prediction.cape;
  const cin  = prediction.cin;
  let score  = 1;
  if (cape > 1000)     score *= 0.6;
  else if (cape > 500) score *= 0.8;
  if (cin > 200)       score *= 1.0;
  else if (cin > 50)   score *= 0.9;
  else                 score *= 0.7;
  return score;
}

function uvScore(prediction: PredictionData): number {
  const uvIndex = prediction.uv_index;
  if (uvIndex < 2) return 0.8;
  if (uvIndex < 5) return 0.9;
  if (uvIndex < 8) return 1.0;
  return 0.95;
}

function aerosolOpticalDepthScore(prediction: PredictionData): number {
  const aod = prediction.aerosol_optical_depth;
  if (aod > 0.8) return 0.3;
  if (aod > 0.5) return 0.5;
  if (aod > 0.3) return 0.7;
  if (aod > 0.1) return 0.9;
  return 0.8;
}

function ozoneScore(prediction: PredictionData): number {
  const ozone = prediction.ozone;
  if (ozone > 150) return 0.4;
  if (ozone > 100) return 0.6;
  if (ozone > 60)  return 0.9;
  if (ozone > 30)  return 0.8;
  return 0.7;
}

function nitrogenDioxideScore(prediction: PredictionData): number {
  const no2 = prediction.nitrogen_dioxide;
  if (no2 > 120) return 0.4;
  if (no2 > 80)  return 0.6;
  if (no2 > 40)  return 0.9;
  if (no2 > 20)  return 0.8;
  return 0.7;
}
