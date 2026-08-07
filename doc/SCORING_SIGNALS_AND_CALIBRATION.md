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

## 4. Model v2 — core metrics & air quality in the score

The reviewer's instinct ("air particulates directly affect colour vibrancy, so
they should count") is physically correct. A vivid sunset is three things
multiplied:

```mermaid
flowchart TD
  Q[Sunset quality] --> C[Canvas: cloud structure]
  Q --> T[Transmission of colour: air/aerosol + humidity + visibility]
  Q --> G[Gate: precipitation]
  T --> A[Air &amp; aerosol — PM2.5, AOD, PM10, AQI]
```

**The core metrics** are the ones that vary *and* are causal — cloud (the canvas)
and the transmission cluster (air/aerosol, humidity, visibility). Pressure, wind
and temperature are **proxies**: they matter only through their effect on the
core (high pressure ⇒ stable, dry, clean air), so weighting them heavily just
re-imports the same signal and inflates the floor.

### Weight change (v1 → v2)

| Factor | Role | v1 | v2 |
|---|---|---:|---:|
| Cloud quality | canvas | 35% | **38%** |
| **Air quality / aerosol** | transmission + colour | 10% | **20%** |
| Humidity | transmission | 13% | 13% |
| Visibility | transmission | 18% | **13%** |
| Pressure | proxy | 12% | **8%** |
| Wind | proxy | 7% | **4%** |
| Temperature | proxy | 5% | **4%** |
| Precipitation | gate (×) | gate | gate |

Causal core (cloud + air + humidity + visibility) rises from 76% → **84%**;
proxies fall from 24% → 16%. This both honours the physics and further relieves
the ~80 compression (less weight on near-constant proxies ⇒ more output variance).

### The air-quality composite

`airQualityScore` (was a 10% PM2.5-plus-a-nudge factor) now blends four signals:

1. **PM2.5 colour curve** — the pollution paradox (peak 12–25 µg/m³).
2. **AOD** — the most direct predictor of reddening; moderate column (0.15–0.35)
   reddens while transmitting, thick (>0.8) dims/greys. Now a full half of the
   composite, not a ±0.05 nudge.
3. **PM10 coarse-dust penalty** — high PM10:PM2.5 ⇒ neutral dust, flattens contrast.
4. **US AQI** — small extra penalty only at hazardous levels (avoids double-
   counting the same particles already in PM2.5/AOD).

### Measured impact (same sky, only the labelled variable changes)

| Scenario | v1 | v2 | air factor v1→v2 |
|---|---:|---:|---|
| Textured cloud + sweet-spot aerosol | 98 | 97 | 100→97 |
| Clear sky, clean air (no cloud canvas) | 86 | 82 | 75→80 |
| Good cloud, thick wildfire smoke | 65 | **56** | 25→31 |
| Decent cloud, hazy urban aerosol (sweet-ish) | 72 | **75** | 78→88 |
| Bland low overcast | 44 | 39 | 97→92 |

Air quality now swings the top-line score by ~10 pts in the extremes — it is a
weighted driver, not decoration. Scenario spread is a healthy 39–97.

### Still deferred

**Penalty-only proxies + window/directional sampling.** Converting the proxy
factors to multiplicative dampers (≈1.0 normally, bite only when extreme) would
remove the residual floor at its source; combined with window sampling (§2) it's
the next model iteration once observed-sunset ground truth exists for validation.

## Decisions

| id | decision | status | rationale | revisit-when |
|---|---|---|---|---|
| SC-1 | Fetch US AQI hourly; surface AQI + PM2.5/PM10 on card | confirmed | fetched data was being dropped; air quality is dual-purpose | — |
| SC-2 | Ship monotonic contrast-stretch calibration | assumed | fixes ~80 clustering, ordering-preserving, reversible | after real-sunset validation data exists |
| SC-3 | Add relative "Top pick" badge (≥55, ≥6-pt margin) | assumed | comparative rank > absolute number for chase decisions | if users want a fuller ranked list |
| SC-4 | Model v2: air/aerosol composite raised to 20%, proxies trimmed (see §4) | confirmed | air particulates are causal for colour; proxies were over-weighted | validate vs observed sunsets |
| SC-7 | Fixed card height (460px), no scroll; detail trimmed to 4 core tiles + one recommendation line + a critical caveat shown only when it applies | confirmed | hobby-app scope: core info at a glance, front/detail same size | — |
| SC-5 | Defer window/directional sampling | assumed | bigger change; point sampling adequate short-term | when calibration validation starts |
| SC-6 | Removed dead `europeanAQIScore` + `european_aqi`/`europeanAQI` fields (read a never-fetched value) | confirmed | constant 0.8, misleading diagnostic | — |
