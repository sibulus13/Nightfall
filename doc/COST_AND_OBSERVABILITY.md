# Cost and Observability

```mermaid
flowchart TD
    R["Request"] --> V["Vercel Hobby<br/>pauses at cap, never bills"]
    V --> N["Neon Free<br/>hard limits, no overage path"]
    V --> G["Google Places<br/>PAID, no hard stop"]
    V --> F["Overpass · Wikipedia · Open-Meteo<br/>free public APIs"]
    G --> B["api_budget_counters<br/>150 calls/day, enforced in Postgres"]
    B --> D["Over budget → OSM-only discovery<br/>request still succeeds"]
```

## Where money can actually leak

Only one layer in this stack can produce an invoice.

| Layer | Plan | Can it bill past the plan? | Control |
| --- | --- | --- | --- |
| Vercel | Hobby | **No** — the project pauses at the included cap | Structural |
| Neon (`nightfall-spots`) | Free | **No** — hard limits, no overage path | Structural |
| Google Places | Pay-as-you-go | **Yes** — Text Search Pro SKU, per request | `api_budget_counters` (below) |
| Overpass / Wikipedia / Open-Meteo | Free public | No | Courtesy rate limits |

Both platform layers are fail-closed by construction, which is a stronger
guarantee than an alert: there is nothing to be alerted *about*, because there
is no billing path to exceed.

## What is NOT available on Hobby

Checked directly on the account — these are Pro-gated and cannot be configured:

- **Spend Management** (spend cap + auto-pause on a dollar amount)
- **Anomaly Alerts** (`Team Settings → Alerts`)
- **Observability Plus** (custom queries, 30-day retention, anomaly detection)

`Team Settings → My Notifications` has no usage or billing category on Hobby —
only Team, Deployments, Domains, Integrations, and Edge Config. Vercel still
sends its own automatic usage-limit emails; they are not configurable.

**Consequence:** the dollar-denominated guard has to live in the application,
not the platform. That is what `src/lib/apiBudget.ts` is for.

## The Places budget guard

Google Places is the only paid dependency, so it is capped per day.

- Counter lives in Postgres (`api_budget_counters`), **not** process memory —
  serverless instances are per-region and short-lived, so a memory counter
  would reset constantly and enforce nothing.
- The increment and the limit check are a single statement, so two concurrent
  lambdas cannot both read "just under" and both proceed.
- Over budget returns `[]`, exactly like a missing key: discovery degrades to
  OSM-only and the request still succeeds. Availability is never traded for
  cost control.
- Default **150/day**, sized to sit inside Google's monthly free allotment for
  the SKU. Override with `GOOGLE_PLACES_DAILY_LIMIT`.
- Every over-budget call logs a warning, so the cap is visible in runtime logs
  rather than silently changing behaviour.

The spot store is the other half of this: a swept tile does not call Places
again for 30 days, so the steady-state Places spend falls as coverage grows.
See [SUNSET_RECOMMENDATION_METRICS_AND_CACHE.md](./SUNSET_RECOMMENDATION_METRICS_AND_CACHE.md).

## Observability that is active

Vercel Observability is on by default for the project and needs no setup. It is
what surfaced the cold-sweep timeout: `Vercel Functions → Timeout 16.7%`.

| Signal | Where |
| --- | --- |
| Function error rate + timeout rate | Observability → Vercel Functions |
| Compute consumed (GB-hrs) | Observability → Compute |
| Per-request logs, warnings, tracebacks | `get_runtime_logs`, or Logs tab |
| Cache tier per request | `searchDiagnostics.cacheStatus` in the API response |
| Deployment failures | Email — already enabled |

`cacheStatus` is the app's own cost telemetry: `miss` means external APIs were
called, `database` and `hit` mean they were not. A rising `miss` rate is the
leading indicator of rising external spend.

## If the app moves to real traffic

The structural guarantees above hold only while both platforms are on free
tiers. Upgrading Vercel to Pro **removes** the pause-instead-of-bill behaviour
and replaces it with metered usage — at which point configuring Spend
Management is no longer optional. Revisit this document at that point.
