import { getNeonSql, hasNeonDatabase } from "~/lib/neon/client";
import { ensureNeonAppSchema } from "~/lib/neon/schema";

/**
 * Hard daily caps on the paid external APIs.
 *
 * Vercel (Hobby) and Neon (Free) cannot bill past their included usage — they
 * pause instead. Google Places can: Text Search with `rating`/`userRatingCount`
 * in the field mask bills at the Pro SKU with no hard stop, so an unusual
 * traffic pattern across many uncached areas is the one path to a surprise
 * invoice. This bounds it.
 *
 * The counter lives in Postgres rather than process memory because serverless
 * instances are per-region and short-lived — a memory counter would reset
 * constantly and enforce nothing.
 */

/**
 * Default sized to sit inside Google's monthly free allotment for the Text
 * Search Pro SKU (~5k/month). Override with `GOOGLE_PLACES_DAILY_LIMIT`.
 */
const DEFAULT_GOOGLE_PLACES_DAILY_LIMIT = 150;

export type BudgetedApi = "google-places";

export function getGooglePlacesDailyLimit(): number {
  const configured = Number(process.env.GOOGLE_PLACES_DAILY_LIMIT);
  return Number.isFinite(configured) && configured >= 0
    ? configured
    : DEFAULT_GOOGLE_PLACES_DAILY_LIMIT;
}

/**
 * Atomically claims one call against today's budget. Returns false once the
 * cap is reached, which callers treat exactly like "no API key configured" —
 * the feature degrades, the request still succeeds.
 *
 * Without a database the cap cannot be enforced, so this allows the call and
 * leaves the per-IP rate limit as the only guard. That is the same posture the
 * app had before the budget existed, not a new risk.
 */
export async function claimDailyApiBudget(
  api: BudgetedApi,
  dailyLimit: number,
): Promise<boolean> {
  if (dailyLimit <= 0) {
    return false;
  }

  if (!hasNeonDatabase()) {
    return true;
  }

  try {
    await ensureNeonAppSchema();

    const sql = getNeonSql();
    // The increment and the limit check happen in one statement so concurrent
    // lambdas cannot both read "just under" and both proceed.
    const rows = (await sql`
      insert into api_budget_counters (api, usage_date, call_count)
      values (${api}, current_date, 1)
      on conflict (api, usage_date) do update
      set call_count = api_budget_counters.call_count + 1,
          updated_at = now()
      returning call_count
    `) as Array<{ call_count: number }>;
    const callCount = rows[0]?.call_count ?? 0;

    if (callCount > dailyLimit) {
      // Logged once per over-budget call so the cap is visible in runtime logs
      // rather than silently changing behaviour.
      console.warn(
        `${api} daily budget exhausted (${callCount - 1}/${dailyLimit}); skipping call.`,
      );
      return false;
    }

    return true;
  } catch (error) {
    console.warn(`${api} budget check failed; allowing the call.`, error);
    return true;
  }
}
