import { beforeEach, describe, expect, it } from "vitest";

// The suite runs in a `node` environment (no DOM) because the rest of it tests
// pure logic. mapSlice persists through localStorage and gates on `window`, so
// stub just those two rather than pulling in jsdom for one file.
const memoryStore = new Map<string, string>();

Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (key: string) => memoryStore.get(key) ?? null,
    setItem: (key: string, value: string) => void memoryStore.set(key, value),
    removeItem: (key: string) => void memoryStore.delete(key),
    clear: () => memoryStore.clear(),
  },
});
Object.defineProperty(globalThis, "window", {
  configurable: true,
  value: globalThis,
});

const reducerModule = await import("../mapSlice");
const reducer = reducerModule.default;
const { hydrateFromLocalStorage, setCurrentLocation } = reducerModule;

const LOCATION_KEY = "sunset-app-last-location";
const NAME_KEY = "sunset-app-last-location-name";

function baseState() {
  return reducer(undefined, { type: "@@INIT" });
}

describe("setCurrentLocation", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("stores a real location", () => {
    const state = reducer(
      baseState(),
      setCurrentLocation({ lat: 49.2827, lng: -123.1207, name: "Vancouver" }),
    );

    expect(state.currentLocation).toEqual({ lat: 49.2827, lng: -123.1207 });
    expect(state.currentLocationName).toBe("Vancouver");
    expect(localStorage.getItem(LOCATION_KEY)).toBe(
      JSON.stringify({ lat: 49.2827, lng: -123.1207 }),
    );
  });

  // The exact corruption observed in production: {0,0} persisted as if real.
  it("refuses the {0,0} 'no location yet' sentinel", () => {
    const state = reducer(
      baseState(),
      setCurrentLocation({ lat: 0, lng: 0, name: "Vancouver" }),
    );

    expect(state.currentLocation).toBeNull();
    expect(localStorage.getItem(LOCATION_KEY)).toBeNull();
  });

  it("refuses out-of-range and non-finite coordinates", () => {
    const outOfRange = reducer(
      baseState(),
      setCurrentLocation({ lat: 999, lng: -123 }),
    );
    const notFinite = reducer(
      baseState(),
      setCurrentLocation({ lat: Number.NaN, lng: -123 }),
    );

    expect(outOfRange.currentLocation).toBeNull();
    expect(notFinite.currentLocation).toBeNull();
  });
});

describe("hydrateFromLocalStorage", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("restores a valid persisted location and name", () => {
    localStorage.setItem(
      LOCATION_KEY,
      JSON.stringify({ lat: 49.2827, lng: -123.1207 }),
    );
    localStorage.setItem(NAME_KEY, JSON.stringify("Vancouver"));

    const state = reducer(baseState(), hydrateFromLocalStorage());

    expect(state.currentLocation).toEqual({ lat: 49.2827, lng: -123.1207 });
    expect(state.currentLocationName).toBe("Vancouver");
  });

  /**
   * Reproduces the reported bug end to end: a browser already holding {0,0}
   * plus a name. Before the fix this rehydrated as a truthy object, so the
   * search bar filled in with "Vancouver" while the map showed
   * "Select a location to view map".
   */
  it("self-heals a browser that already persisted {0,0}", () => {
    localStorage.setItem(LOCATION_KEY, JSON.stringify({ lat: 0, lng: 0 }));
    localStorage.setItem(NAME_KEY, JSON.stringify("Vancouver"));

    const state = reducer(baseState(), hydrateFromLocalStorage());

    expect(state.currentLocation).toBeNull();
    // The name must go too — a name with no coordinates is exactly the
    // disagreement between the search bar and the map.
    expect(state.currentLocationName).toBeNull();
    // And both poisoned keys are cleared so they cannot come back next load.
    expect(localStorage.getItem(LOCATION_KEY)).toBeNull();
    expect(localStorage.getItem(NAME_KEY)).toBeNull();
  });

  it("keeps a valid location and name intact on the happy path", () => {
    localStorage.setItem(
      LOCATION_KEY,
      JSON.stringify({ lat: 49.2827, lng: -123.1207 }),
    );
    localStorage.setItem(NAME_KEY, JSON.stringify("Vancouver"));

    const state = reducer(baseState(), hydrateFromLocalStorage());

    expect(state.currentLocation).not.toBeNull();
    expect(localStorage.getItem(LOCATION_KEY)).not.toBeNull();
    expect(localStorage.getItem(NAME_KEY)).not.toBeNull();
  });

  it("leaves storage alone when no location was ever persisted", () => {
    const state = reducer(baseState(), hydrateFromLocalStorage());

    expect(state.currentLocation).toBeNull();
    expect(state.currentLocationName).toBeNull();
  });
});
