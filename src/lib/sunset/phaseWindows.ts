import { getTimes } from "suncalc";
import type { SunsetSpot } from "~/types/sunsetSpot";

type Phase = SunsetSpot["bestPhase"];

export interface PhaseWindow {
  start: Date;
  end: Date;
}

export type PhaseWindows = Record<Phase, PhaseWindow>;

// suncalc's runtime typings resolve to `any` in the lint/build context, so pin
// the one function we use to an explicit signature (same approach as terrain.ts).
const getSunTimes = getTimes as (
  date: Date,
  latitude: number,
  longitude: number,
) => {
  goldenHour: Date;
  sunsetStart: Date;
  sunset: Date;
  dusk: Date;
  nauticalDusk: Date;
};

/**
 * Absolute clock windows for each sunset phase at a place on a given day.
 *
 * Three of the five boundaries are real solar events, so they are read straight
 * from suncalc rather than approximated:
 * - `goldenHour`  sun at +6 deg elevation
 * - `sunsetStart` the disk first touches the horizon
 * - `sunset`      the disk fully disappears
 * - `dusk`        civil dusk, sun at -6 deg
 * - `nauticalDusk` sun at -12 deg
 *
 * The Belt of Venus / civil-twilight split is a photographic convention, not a
 * solar event: the anti-twilight arch dominates the earlier part of civil
 * twilight and peak afterglow the later part. Splitting at the MIDPOINT of
 * sunset->dusk rather than at a fixed "20 minutes after sunset" matters because
 * civil twilight is not a fixed length — measured today it runs 39 min at
 * Vancouver and 22 min at Quito, and far longer at high latitude. A 20-minute
 * offset collapses the civil-twilight window to almost nothing near the
 * equator, and lands far too early in the evening up north.
 *
 * Returns null where the day has no true sunset (polar day/night), where
 * suncalc yields Invalid Date — callers then fall back to the relative
 * descriptions alone.
 */
export function getPhaseWindows(
  date: Date,
  latitude: number,
  longitude: number,
): PhaseWindows | null {
  const times = getSunTimes(date, latitude, longitude);
  const goldenHourStart = times.goldenHour;
  const sunsetStart = times.sunsetStart;
  const sunset = times.sunset;
  const civilDusk = times.dusk;
  const nauticalDusk = times.nauticalDusk;

  const boundaries = [
    goldenHourStart,
    sunsetStart,
    sunset,
    civilDusk,
    nauticalDusk,
  ];

  if (boundaries.some((boundary) => !isValidDate(boundary))) {
    return null;
  }

  // A non-monotonic sequence means the solar geometry does not produce an
  // ordinary sunset here today; showing derived times would be worse than none.
  for (let i = 1; i < boundaries.length; i++) {
    if (boundaries[i]!.getTime() < boundaries[i - 1]!.getTime()) {
      return null;
    }
  }

  const afterglowSplit = new Date(
    (sunset.getTime() + civilDusk.getTime()) / 2,
  );

  return {
    goldenHour: { start: goldenHourStart, end: sunsetStart },
    sunDisk: { start: sunsetStart, end: sunset },
    beltOfVenus: { start: sunset, end: afterglowSplit },
    civilTwilight: { start: afterglowSplit, end: civilDusk },
    blueHour: { start: civilDusk, end: nauticalDusk },
  };
}

/**
 * Compact range for a narrow timeline column, e.g. "7:42–8:31 PM" or
 * "19:42–20:31". The meridiem is printed once at the end when the locale uses
 * one and both ends share it — two full timestamps do not fit in a fifth of the
 * filter card.
 */
export function formatPhaseWindow(window: PhaseWindow, locale?: string): string {
  const formatter = new Intl.DateTimeFormat(locale, {
    hour: "numeric",
    minute: "2-digit",
  });
  const start = splitTimeParts(formatter, window.start);
  const end = splitTimeParts(formatter, window.end);

  if (end.dayPeriod && start.dayPeriod === end.dayPeriod) {
    return `${start.time}–${end.time} ${end.dayPeriod}`;
  }

  if (start.dayPeriod || end.dayPeriod) {
    return `${start.time}${start.dayPeriod ? ` ${start.dayPeriod}` : ""}–${end.time}${end.dayPeriod ? ` ${end.dayPeriod}` : ""}`;
  }

  return `${start.time}–${end.time}`;
}

function splitTimeParts(
  formatter: Intl.DateTimeFormat,
  value: Date,
): { time: string; dayPeriod: string | null } {
  const parts = formatter.formatToParts(value);
  const dayPeriod =
    parts.find((part) => part.type === "dayPeriod")?.value ?? null;
  const time = parts
    .filter((part) => part.type !== "dayPeriod" && part.type !== "literal")
    .map((part) => part.value)
    .join(":");

  return { time, dayPeriod };
}

function isValidDate(value: Date): boolean {
  return value instanceof Date && !Number.isNaN(value.getTime());
}
