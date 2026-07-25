# Backlog — future scope

Ideas parked for later, not yet scheduled.

## Discover: browse-all spots + hidden gems page

A dedicated **spots directory** — a list and/or standalone page that surfaces
*every* discovered spot for an area (not just the top handful shown in the
planner), plus "hidden" locations the recommendation algorithm rates highly but
that don't surface today (lower-popularity but strong terrain/phase fit).

- **List view:** all candidate spots for the current area, ranked by the current
  recommendation algorithm (terrain view-quality + phase fit + popularity),
  filterable by phase / location type / scene quality.
- **Page view:** a shareable/indexable page per area (SEO-friendly, like the
  existing `/locations/[slug]` guides) listing the full ranked set.
- **"Unlock hidden spots":** deliberately include algorithm-strong but
  low-popularity candidates that the top-N planner list trims, so users can
  discover under-the-radar viewpoints.
- Reuses the existing `discoverSunsetLocations` pipeline + ranking; the delta is
  presentation (full set vs top-N) and a browsable surface.

_Logged 2026-07-20 during the discovery-followups session._

---

## Information architecture: is `/App` the real homepage?

Today `/` is a marketing hero and `/App` is the planner; a returning-visitor
cookie already redirects `/` → `/App`. Question: should `/App` just *be* the
homepage?

- **Recommendation:** keep both but clarify roles. `/` stays the SEO/marketing
  landing (indexable, hero, guides) for first-touch + search traffic; `/App` is
  the product. Consider making `/App` the default for known users (already
  half-done via the cookie) and tightening `/` to funnel into the planner faster.
- Ties into the header/nav item below — the "Open planner" CTA and the active-nav
  treatment should follow from whichever IA we pick.

## Mobile + desktop interactivity parity (no hover on mobile)

The new pressable affordances (filter pills, phase timeline) lean on `:hover`,
which **doesn't exist on touch**. Ensure the app feels equally interactive on
mobile.

- **Recommendation:** make selection legible from resting + `:active` state alone
  (filled colour, ✓, scale) so hover is a desktop enhancement, not the only
  signal. Audit tap targets for ≥44px, add `active:` press feedback everywhere,
  and verify the one-viewport layout + map gestures on real devices.
- Check the phase timeline / pills specifically — their affordance is currently
  hover-weighted.

## Ensure every sunset phase has ≥1 recommended spot

Some phases surface zero spots (the "best spot for phase X" can be empty when no
candidate scores well for it), leaving gaps in the timeline.

- **Options:**
  1. **Guaranteed fill (lenient fallback):** if a phase has no qualifying spot,
     surface the best *available* spot for it even below threshold, clearly
     marked as a softer suggestion.
  2. **Widen discovery** for under-served phases (larger radius / relaxed terrain
     gate) only when a phase comes up empty.
  3. **Honest empty state:** explicitly say "no strong spot for the Belt of Venus
     here — try a clearer eastern horizon nearby."
- **Recommendation:** (1) with a visible "best available" tag — never a hard
  empty for a phase, but don't misrepresent a weak spot as strong. Reuses the
  existing per-phase ranking (`phaseScores`); the delta is the fallback pick +
  labelling.

## MCP: rate limiting, auth for power users, usage tracking

Current state: `/api/mcp` is an unauthenticated, hand-rolled JSON-RPC endpoint
(3 tools) with the same in-memory per-IP rate limiter as the other routes.

- **Rate limiting:** in-memory limiter is per-instance only — swap to Upstash/KV
  for real multi-instance limits in prod (already flagged for the other routes).
- **Authentication for power users:** add API keys (per-key rate tiers) so heavy
  programmatic users are identified + throttled independently; MCP spec supports
  auth headers. Gate higher limits / more tools behind a key.
- **Usage tracking (both apps + MCP):**
  - Web app: confirm analytics coverage — `@vercel/analytics` is wired, plus GA
    via `NEXT_PUBLIC_GOOGLE_TAG_ID`. Verify events beyond pageviews (search,
    spot select, predict).
  - MCP / programmatic: log per-tool, per-key call counts + latency (structured
    logs → a dashboard or KV counters). Nothing tracks MCP usage today.
- **Recommendation:** sequence = KV rate limiter → API keys → per-key usage
  metrics. Do it before promoting the MCP endpoint publicly.

## Visual system: button hierarchy + gradient overuse

The sunset gradient is applied to *many* buttons (CTAs, Miko, send, etc.), which
dilutes it — when everything is the hero colour, nothing is.

- **Recommendation:** define a small token system — **one** primary/core-action
  colour (the gradient reserved for the single most important action per view,
  e.g. "Open planner" / "Predict"), a **secondary** (outline/neutral) for
  supporting actions, and an **accent** for selection/highlight. Demote most
  gradient buttons to secondary. One core action button per screen.
- Codify in `tailwind.config` tokens + the shadcn `Button` variants (already have
  `default`/`outline`/`ghost`) so it's enforced, not per-component.

## Header / nav cleanup + active-page state

- The **"Planner" page header** (the big "Choose the sky, then choose the place")
  belongs on the hero/landing; on the planner page it should be **simplified**
  (it costs vertical space against the one-viewport goal).
- **"Open planner" CTA:** when already on `/App`, hide it or fold it into the
  nav (it's redundant there).
- **Active-nav highlight:** the current page should be visibly marked in the
  navbar (usePathname → active style) so users know where they are without
  reading the URL.
- **Recommendation:** all three together as a small "nav/IA polish" pass —
  low-risk, high-legibility, and reclaims planner viewport space.

_Items above logged 2026-07-20 at session close (post-panel-consolidation)._

## Spot store follow-ups (post spot-persistence)

- **Expired-sweep reaper.** `sunset_spot_sweeps` rows past the 30-day TTL and
  `sunset_spots` rows on a superseded `SPOT_DATA_VERSION` are never deleted —
  they just stop matching. Harmless at current volume; wants a daily Vercel cron
  (`delete from ... where data_version <> $current`) before the table gets large.
- **Unbounded tile read.** `readSpotsNear` has no `LIMIT`; it is bounded only by
  how much a sweep found. Dense metros are fine today, but a `limit` + a
  score-ordered column would make the ceiling explicit.
- **Background refresh on stale coverage.** Coverage is currently binary: fresh
  → serve, expired → re-sweep and make the user wait. Serving stale spots
  immediately and re-sweeping in the background (`waitUntil`) would remove the
  once-a-month latency spike per tile.
- **`sunset_spots` has no spatial index.** A btree on `(latitude, longitude)`
  serves the bounding-box prefilter; PostGIS/geohash would be better if spot
  volume grows past a few hundred thousand rows.

_Items above logged 2026-07-24 (spot persistence + progressive disclosure)._

## Production credentials still missing (2026-07-24)

Neon is now provisioned (`nightfall-spots`, Free plan) and `DATABASE_URL` is
live in all environments. Still absent from Vercel:

- **`GOOGLE_PLACES_API_KEY`** — was local-only and was lost when `vercel env pull`
  rewrote `.env.local` during the Neon install. It is NOT the same string as
  `NEXT_PUBLIC_GOOGLE_MAPS_API_KEY` (verified: that key is HTTP-referrer
  restricted and returns `API_KEY_HTTP_REFERRER_BLOCKED` server-side). Needs a
  new unrestricted server key from Google Cloud Console, then
  `vercel env add GOOGLE_PLACES_API_KEY production`. Popularity ranking is off
  until then. The daily budget guard is already in place for when it returns.
- **`GEMINI_API_KEY`** — Miko chat + city-guide AI degrade to keyword routing.
- **`MONGODB_URI`** — `/api/api-waitlist` is broken and `instrumentation.js`
  throws on every cold start. Either set it or remove the Mongo instrumentation.
- **`OPENWEATHER_API_KEY`** — also lost, but unreferenced in `src/`; likely dead
  config that can simply be dropped.

## Overpass timeout headroom (2026-07-24)

Dense metros sit near the limit: the Vancouver high-confidence pass measured
6.9s against `OSM_TIMEOUT_SECONDS=8` / `CLIENT_TIMEOUT_MS=9000`, and from `iad1`
it crosses — Vancouver serves validated seeds only. Now largely masked by the
spot store (a tile only needs one successful sweep), but worth either raising
the timeouts or splitting the query per feature class.

## Phase times render in the viewer's timezone, not the location's (2026-07-24)

`PhaseTimeline` now shows absolute clock windows per sunset phase. They are
formatted with `Intl.DateTimeFormat` in the **browser's** timezone, matching the
app's existing convention (`lib/time/helper.ts` `formatTime`, and the spot
popup's golden-hour display).

That is wrong for a remote search: browsing Sydney from Vancouver shows Sydney's
sunset rendered in Pacific time. The bug predates this change — it applies to
the golden-hour times already shown on each spot — but surfacing five ranges on
the filter card makes it much more visible.

Fix needs a lat/lon → IANA timezone lookup (`tz-lookup` or similar, ~50 kB) fed
into the formatter's `timeZone` option; `formatPhaseWindow` already accepts a
locale and would take a `timeZone` the same way. Do it for the whole app at
once, not just the timeline, so the two displays cannot disagree.

## Consolidate location state behind one accessor (2026-07-24)

The `{0,0}` sentinel bug (fixed in `a1ff9d5`) was a symptom. "Current location"
currently has **four** persisted representations written by three modules:

| Key | Written by | Read by |
| --- | --- | --- |
| `sunset-app-last-location` | `mapSlice` reducer | `mapSlice` hydrate |
| `sunset-app-last-location-name` | `mapSlice` reducer | `mapSlice` hydrate |
| `lat` / `lon` (bare keys) | `usePrediction` | `page.tsx` fallback, `hasPersistedLocation` |
| `nightfalls-last-location` (cookie) | `locationPersistence` | `middleware.ts`, `page.tsx` |

Plus in-memory copies: `page.tsx` holds its own `currentLocation` useState
(20 refs) alongside the Redux `map.currentLocation`.

**Proposal — one owner, not one blob.** Add `useCurrentLocation()` as the sole
accessor, backed by `mapSlice` (already the source of truth) with all
persistence and validation inside the reducer:

```ts
type CurrentLocation = { lat: number; lng: number; name: string | null };
useCurrentLocation(): {
  location: CurrentLocation | null;  // null is the ONLY "unset" — no sentinels
  setLocation(next: { lat: number; lng: number; name?: string }): void;
  clearLocation(): void;
}
```

Then: delete the bare `lat`/`lon` keys (migrate `usePrediction` and
`hasPersistedLocation` to the hook), and drop `page.tsx`'s local
`currentLocation` useState so there is one in-memory copy.

**Do NOT collapse `sunsetMap`'s `center` and `queryCenter`.** Those look like
duplication (54 refs) but are genuinely different concepts — map viewport vs.
the anchor recommendations were fetched for. They must diverge; that is what
lets you pan without refetching. Name them better rather than merging them.

Sequencing matters: the sentinel fix had to land first. Hookifying on top of a
type that can represent "nowhere" two different ways would have centralised the
bug behind a nicer API instead of removing it.
