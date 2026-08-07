# Forecast Signals, Sampling & Score Calibration

_Analysis + changes, 2026-08-06. Covers three questions raised in review: (1)
are the right signals reaching the cards, (2) is single-instant interpolation the
best sampling strategy, (3) why does every dry day score ~80._

## 1. Signal flow — fetched vs. scored vs. shown

```mermaid
flowchart TD
  F[Fetched from Open-Meteo] --> S[Scored in model]
  S --> D[Displayed on card]
  F -.->|PM10, US AQI: fetched, unused| X[(dropped)]
  S -.->|humidity, wind, temp, particulate, precip: scored, hidden| X
```

| Signal | Fetched | Scored | On card (before) | On card (now) |
|---|:---:|:---:|:---:|:---:|
| Cloud (low/mid/high) | ✅ | 35% | ✅ | ✅ |
| Visibility | ✅ | 18% | ✅ | ✅ |
| Humidity | ✅ | 13% | ❌ | ✅ |
| Pressure | ✅ | 12% | ✅ | ✅ |
| Particulate (PM2.5+AOD) | ✅ | 10% | ❌ | ✅ (air panel) |
| Wind | ✅ | 7% | ❌ | ✅ |
| Temperature | ✅ | 5% | ❌ | (in model) |
| **Precipitation** | ✅ | ×gate | ❌ | ✅ (**rain gate**) |
| PM10 | ✅ | — | ❌ | ✅ (air panel) |
| US AQI | ✅ (current only) | — | ❌ | ✅ (**now fetched hourly**) |
| European AQI | ❌ | ~~diagnostic~~ | ❌ | **removed (dead code)** |
| Ozone / NO₂ | ✅ | diagnostic | ❌ | — |

**Data-plumbing bugs found & fixed:**
- **US AQI** was fetched as `current` only, then discarded. Now fetched **hourly**
  and interpolated to sunset time, so the card shows a real per-evening AQI.
- **PM10** flowed through the entire pipeline unused. Now drives a coarse-dust
  haze read on the air panel (high PM10:PM2.5 ratio ⇒ paler sky).
- **`europeanAQIScore` reads `european_aqi`, which is never fetched** ⇒ constant
  `0.8` for every location on Earth. It is diagnostic-only (not in the score),
  so harmless, but it is dead code — flagged for removal.

**Design stance on air quality:** PM2.5 and AOD are *causal for colour* (belong
in the score — already there). AQI is a *health/communication* number (belongs
on the card as context + caveat, **not** as a heavy score driver). The two are
surfaced together but never conflated.

## 2. Is linear interpolation the right sampling strategy?

**Verdict: the interpolation method is fine; the single-instant sampling is the
real limitation.**

Linear interpolation between the two bracketing hourly samples is correct for
smoothly-varying continuous fields (temp, pressure, humidity, cloud fraction).
`weather_code` is sampled `"closest"` — right call, since it's categorical.

The weakness is not *how* we interpolate but *what* we sample: **one grid cell at
one instant (the sunset minute).** Sunset quality is a path-integrated,
time-evolving phenomenon:

```mermaid
flowchart TD
  A[Single point at sunset minute] --> B{Misses}
  B --> C[Cloud at the western horizon vs overhead]
  B --> D[Evolution across golden hour to civil twilight]
  B --> E[Upstream cloud advecting in]
```

**Recommended (proposed, not yet built):**
- **Window sampling** — aggregate the hourly track from ~golden hour to civil
  twilight (sunset−60 min → sunset+30 min) instead of one instant. A clear slot
  opening on the horizon 20 min after sunset is exactly what makes a sky glorious
  and is invisible to point sampling.
- **Directional weighting** — conditions toward the sunset azimuth matter more
  than overhead; the repo already has `bearing.ts` to support this.

## 3. Why every dry day scores ~80 (the discrimination problem)

### Root cause — a high, near-constant floor

Six of the seven weighted factors sit near their ceiling on any ordinary dry day
(visibility of clear air ≈ 1.0, wind < 15 km/h ≈ 1.0, temp 0–35 °C ≈ 0.9+,
pressure 1005–1025 ≈ 0.9, aerosol of clean air ≈ 0.85). Only **cloud** (35%) and
the **precipitation gate** actually move. So:

```
base ≈ 0.35·cloud + 0.65·(~0.85)  ≈  0.35·cloud + 0.55
```

That pins the raw score into a **narrow 0.66–0.90 band** for every rain-free
evening — the "everything is ~80" the reviewer saw. The model is effectively
bimodal: ~80 when dry, near-zero when the rain gate fires, little in between.

### Fix shipped — monotonic contrast-stretch calibration

`calibrateScore()` remaps the crowded band across the full range via a
piecewise-linear curve. **Monotonic ⇒ never reorders two skies.** Per-factor
tiles stay uncalibrated (they report absolute factor quality); only the top-line
score is stretched.

| Cloud quality | raw base | **old** score | **new** score |
|---|---|---|---|
| 1.00 (textured, glorious) | 0.90 | 90 | **92** |
| 0.85 | 0.85 | 85 | 85 |
| 0.70 | 0.80 | 80 | **75** |
| 0.55 | 0.75 | 75 | **62** |
| 0.40 | 0.69 | 69 | **49** |
| 0.30 (bland) | 0.66 | 66 | **42** |
| 0.15 (poor) | 0.61 | 61 | **33** |

Dynamic range across cloud variation roughly **doubles** (59 pts vs 29). Rain-gated
days now genuinely crater (dry 76 → 60% rain 16 → 90% rain 2).

### Fix shipped — relative "Top pick" ranking

A *comparative* signal answers "which evening should I chase" better than any
absolute number. The forecast list now flags the single standout day — but only
when it's worth chasing (≥55) **and** beats the runner-up by ≥6 pts, so a flat
week honestly crowns nobody.

### Proposed (NOT yet applied — changes every live score)

**Penalty-only reweighting.** The principled cure for the high floor: keep cloud
+ AOD as the additive "colour potential", and convert the near-constant factors
(visibility, wind, temperature, humidity) into **multiplicative dampers that sit
at ~1.0 normally and only bite when genuinely bad**. This removes the ~0.55
constant floor at its source rather than stretching around it, and lets AOD —
the most physically-direct predictor of redness — carry more direct weight.
Deferred because it reorders scores on a live site and wants validation against
real observed sunsets first.

## Decisions

| id | decision | status | rationale | revisit-when |
|---|---|---|---|---|
| SC-1 | Fetch US AQI hourly; surface AQI + PM2.5/PM10 on card | confirmed | fetched data was being dropped; air quality is dual-purpose | — |
| SC-2 | Ship monotonic contrast-stretch calibration | assumed | fixes ~80 clustering, ordering-preserving, reversible | after real-sunset validation data exists |
| SC-3 | Add relative "Top pick" badge (≥55, ≥6-pt margin) | assumed | comparative rank > absolute number for chase decisions | if users want a fuller ranked list |
| SC-4 | Defer penalty-only reweighting | assumed | principled but reorders live scores; needs ground truth | when observed-sunset labels are collected |
| SC-5 | Defer window/directional sampling | assumed | bigger change; point sampling adequate short-term | when calibration validation starts |
| SC-6 | Removed dead `europeanAQIScore` + `european_aqi`/`europeanAQI` fields (read a never-fetched value) | confirmed | constant 0.8, misleading diagnostic | — |
