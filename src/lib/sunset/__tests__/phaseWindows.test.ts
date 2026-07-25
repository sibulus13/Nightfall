import { describe, expect, it } from "vitest";
import { formatPhaseWindow, getPhaseWindows } from "../phaseWindows";

const VANCOUVER = { latitude: 49.2827, longitude: -123.1207 };
// Well inside the Arctic Circle — no true sunset around the June solstice.
const LONGYEARBYEN = { latitude: 78.2232, longitude: 15.6267 };

describe("getPhaseWindows", () => {
  it("returns the five phases in chronological order", () => {
    const windows = getPhaseWindows(
      new Date("2026-07-24T12:00:00Z"),
      VANCOUVER.latitude,
      VANCOUVER.longitude,
    );

    expect(windows).not.toBeNull();

    const ordered = [
      windows!.goldenHour,
      windows!.sunDisk,
      windows!.beltOfVenus,
      windows!.civilTwilight,
      windows!.blueHour,
    ];

    ordered.forEach((window) => {
      expect(window.end.getTime()).toBeGreaterThanOrEqual(window.start.getTime());
    });

    // Phases are contiguous — each one starts where the previous ended, so the
    // timeline reads as one unbroken sequence.
    for (let i = 1; i < ordered.length; i++) {
      expect(ordered[i]!.start.getTime()).toBe(ordered[i - 1]!.end.getTime());
    }
  });

  it("puts the sun-disk window around actual sunset and keeps it short", () => {
    const windows = getPhaseWindows(
      new Date("2026-07-24T12:00:00Z"),
      VANCOUVER.latitude,
      VANCOUVER.longitude,
    )!;
    const diskMinutes =
      (windows.sunDisk.end.getTime() - windows.sunDisk.start.getTime()) / 60_000;

    // The disk takes single-digit minutes to cross the horizon at this latitude.
    expect(diskMinutes).toBeGreaterThan(0);
    expect(diskMinutes).toBeLessThan(15);
  });

  it("splits belt-of-venus and civil twilight at the midpoint of civil twilight", () => {
    const windows = getPhaseWindows(
      new Date("2026-07-24T12:00:00Z"),
      VANCOUVER.latitude,
      VANCOUVER.longitude,
    )!;
    const beltLength =
      windows.beltOfVenus.end.getTime() - windows.beltOfVenus.start.getTime();
    const civilLength =
      windows.civilTwilight.end.getTime() -
      windows.civilTwilight.start.getTime();

    // Within 1ms — an odd total millisecond count cannot halve exactly.
    expect(Math.abs(beltLength - civilLength)).toBeLessThanOrEqual(1);
  });

  it("scales the split with latitude instead of a fixed offset", () => {
    const vancouver = getPhaseWindows(
      new Date("2026-12-21T12:00:00Z"),
      VANCOUVER.latitude,
      VANCOUVER.longitude,
    )!;
    // Near the equator civil twilight is far shorter than at 49 deg north; a
    // hardcoded "20 minutes after sunset" would fall outside it entirely.
    const quito = getPhaseWindows(
      new Date("2026-12-21T12:00:00Z"),
      -0.1807,
      -78.4678,
    )!;

    const vancouverCivil =
      vancouver.civilTwilight.end.getTime() - vancouver.beltOfVenus.start.getTime();
    const quitoCivil =
      quito.civilTwilight.end.getTime() - quito.beltOfVenus.start.getTime();

    expect(quitoCivil).toBeLessThan(vancouverCivil);
  });

  it("returns null where the day has no true sunset", () => {
    const windows = getPhaseWindows(
      new Date("2026-06-21T12:00:00Z"),
      LONGYEARBYEN.latitude,
      LONGYEARBYEN.longitude,
    );

    expect(windows).toBeNull();
  });
});

describe("formatPhaseWindow", () => {
  // Built in LOCAL time, not UTC — these assert on formatted local output, so
  // a UTC literal would make the test pass or fail depending on the machine.
  const window = {
    start: new Date(2026, 6, 24, 19, 42),
    end: new Date(2026, 6, 24, 20, 31),
  };

  it("prints the meridiem once when both ends share it", () => {
    const formatted = formatPhaseWindow(window, "en-US");

    expect(formatted).toBe("7:42–8:31 PM");
  });

  it("omits the meridiem entirely for 24-hour locales", () => {
    const formatted = formatPhaseWindow(window, "en-GB");

    expect(formatted).toBe("19:42–20:31");
  });

  it("keeps both meridiems when the window crosses noon or midnight", () => {
    const crossing = {
      start: new Date(2026, 6, 24, 18, 30),
      end: new Date(2026, 6, 25, 6, 30),
    };
    const formatted = formatPhaseWindow(crossing, "en-US");

    expect(formatted).toMatch(/PM/);
    expect(formatted).toMatch(/AM/);
  });
});
