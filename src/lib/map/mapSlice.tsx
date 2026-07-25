import { createSlice, createAsyncThunk } from "@reduxjs/toolkit";
import {
  clearBrowserLocationPreference,
  isValidLocation,
  saveBrowserLocationPreference,
} from "~/lib/browser/locationPersistence";
import { type Prediction, type ScoreStats } from "../sunset/type";
import { getSunsetPrediction } from "../sunset/sunset";
import { aggregateScores } from "../sunset/scoring";

interface MapMarker {
  lat: number;
  lng: number;
  id: string;
}

// Cache for API responses to prevent duplicate calls
type ApiCache = Record<
  string,
  {
    data: Prediction[];
    timestamp: number;
    expiresAt: number;
  }
>;

const apiCache: ApiCache = {};
const CACHE_DURATION = 30 * 60 * 1000; // 30 minutes

// Helper function to create cache key
const createCacheKey = (lat: number, lng: number) =>
  `${lat.toFixed(4)}_${lng.toFixed(4)}`;

// Helper function to check if cache is valid
const isCacheValid = (cacheKey: string): boolean => {
  const cached = apiCache[cacheKey];
  return !!(cached && Date.now() < cached.expiresAt);
};

// Helper function to ensure today is first in the dates array
const ensureTodayFirst = (dates: string[]): string[] => {
  if (dates.length === 0) return dates;

  // Get today's date in local timezone, not UTC
  const now = new Date();
  const today =
    now.getFullYear() +
    "-" +
    String(now.getMonth() + 1).padStart(2, "0") +
    "-" +
    String(now.getDate()).padStart(2, "0");

  const todayIndex = dates.findIndex((date) => date === today);

  if (todayIndex === -1) {
    // Today is not in the list, add it at the beginning
    return [today, ...dates];
  } else if (todayIndex === 0) {
    // Today is already first
    return dates;
  } else {
    // Move today to the beginning
    const newDates = [...dates];
    const [todayDate] = newDates.splice(todayIndex, 1);
    if (todayDate === undefined) {
      throw new Error("Failed to extract today date from array");
    }
    return [todayDate, ...newDates];
  }
};

interface MapState {
  markers: MapMarker[];
  predictions: Record<string, Prediction | null>;
  loadingStates: Record<string, boolean>;
  isCalculating: boolean;
  availableDates: string[];
  selectedDayIndex: number;
  currentLocation: { lat: number; lng: number } | null;
  // Human-readable name of the current location, carried from the place the
  // user selected so the search bar can reflect it immediately without a
  // reverse-geocode round-trip (which is also referrer-restricted).
  currentLocationName: string | null;
  isRateLimited: boolean;
  rateLimitMessage: string;
  cachedLocations: string[];
  dayStats: ScoreStats | null;
}

// Helper functions for localStorage
const saveToLocalStorage = (key: string, data: unknown) => {
  try {
    if (typeof window !== "undefined") {
      localStorage.setItem(key, JSON.stringify(data));
    }
  } catch (error) {
    console.error("Error saving to localStorage:", error);
  }
};

const loadFromLocalStorage = (key: string): unknown => {
  try {
    if (typeof window !== "undefined") {
      const item = localStorage.getItem(key);
      return item ? JSON.parse(item) : null;
    }
  } catch (error) {
    console.error("Error loading from localStorage:", error);
  }
  return null;
};

// Default initial state (used for SSR)
const getDefaultInitialState = (): MapState => ({
  markers: [],
  predictions: {},
  loadingStates: {},
  isCalculating: false,
  availableDates: [],
  selectedDayIndex: 0,
  currentLocation: null,
  currentLocationName: null,
  isRateLimited: false,
  rateLimitMessage: "",
  cachedLocations: [],
  dayStats: null,
});

const LOCATION_NAME_STORAGE_KEY = "sunset-app-last-location-name";

const initialState: MapState = getDefaultInitialState();

// Async thunk to fetch predictions for a marker with caching
export const fetchMarkerPrediction = createAsyncThunk(
  "map/fetchMarkerPrediction",
  async ({
    markerId,
    lat,
    lng,
    dayIndex,
  }: {
    markerId: string;
    lat: number;
    lng: number;
    dayIndex: number;
  }) => {
    const cacheKey = createCacheKey(lat, lng);

    // Check if we have valid cached data
    if (isCacheValid(cacheKey)) {
      const cachedData = apiCache[cacheKey]?.data;
      if (cachedData) {
        return {
          markerId,
          prediction: cachedData[dayIndex] ?? null,
          fromCache: true,
        };
      }
    }

    // Fetch new data if not cached
    const predictionResults = await getSunsetPrediction(lat, lng);

    // Cache the results
    apiCache[cacheKey] = {
      data: predictionResults,
      timestamp: Date.now(),
      expiresAt: Date.now() + CACHE_DURATION,
    };

    return {
      markerId,
      prediction: predictionResults[dayIndex] ?? null,
      fromCache: false,
    };
  },
);

// Async thunk to fetch available dates with caching
export const fetchAvailableDates = createAsyncThunk(
  "map/fetchAvailableDates",
  async ({ lat, lng }: { lat: number; lng: number }) => {
    const cacheKey = createCacheKey(lat, lng);

    // If we have cached data, extract dates from it
    if (isCacheValid(cacheKey)) {
      const cachedData = apiCache[cacheKey]?.data;
      if (cachedData) {
        // Extract dates from the cached predictions
        const dates = cachedData
          .map((pred) => {
            // Extract just the date part from sunset_time to avoid timezone issues
            const sunsetTime = pred.sunset_time;
            if (sunsetTime.includes("T")) {
              // If it's a full datetime, extract just the date part
              return sunsetTime.split("T")[0];
            } else {
              // If it's just a date string, use it directly
              return sunsetTime;
            }
          })
          .filter((date): date is string => date !== undefined);

        // Ensure today is first in the list
        return ensureTodayFirst(
          dates.filter((date): date is string => date !== undefined),
        );
      }
    }

    // Fetch new data if not cached - limit to 6 days to match predictions
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lng}&hourly=weather_code,relative_humidity_2m,cloud_cover,cloud_cover_low,cloud_cover_mid,cloud_cover_high,visibility&daily=sunrise,sunset,daylight_duration,sunshine_duration&forecast_days=6`;
    const res = await fetch(url);

    // Check for rate limit error
    if (res.status === 429) {
      throw new Error("429 Too Many Requests");
    }

    if (!res.ok) {
      throw new Error(`HTTP error! status: ${res.status}`);
    }

    const forecast = (await res.json()) as { daily?: { time?: string[] } };
    const rawDates = forecast.daily?.time ?? [];

    // Convert dates to consistent ISO format to match cached data format
    const dates = rawDates.map((dateString) => {
      // Ensure the date is treated as local date, not UTC
      const date = new Date(dateString + "T00:00:00");
      return date.toISOString().split("T")[0];
    });

    // Ensure today is first in the list
    return ensureTodayFirst(
      dates.filter((date): date is string => date !== undefined),
    );
  },
);

// Batch fetch predictions for multiple markers
export const fetchBatchPredictions = createAsyncThunk(
  "map/fetchBatchPredictions",
  async ({
    markers,
    dayIndex,
    availableDates,
  }: {
    markers: MapMarker[];
    dayIndex: number;
    availableDates: string[];
  }) => {
    const results = await Promise.allSettled(
      markers.map(async (marker) => {
        const cacheKey = createCacheKey(marker.lat, marker.lng);

        // Check cache first
        if (isCacheValid(cacheKey)) {
          const cachedData = apiCache[cacheKey]?.data;
          if (cachedData) {
            // Find the prediction that matches the selected date
            const selectedDate = availableDates[dayIndex];
            const matchingPrediction = cachedData.find((pred) => {
              const predDate = pred.sunset_time.includes("T")
                ? pred.sunset_time.split("T")[0]
                : pred.sunset_time;
              return predDate === selectedDate;
            });

            return {
              markerId: marker.id,
              prediction: matchingPrediction ?? null,
              fromCache: true,
            };
          }
        }

        // Fetch new data
        try {
          const predictionResults = await getSunsetPrediction(
            marker.lat,
            marker.lng,
          );

          // Cache the results
          if (predictionResults) {
            apiCache[cacheKey] = {
              data: predictionResults,
              timestamp: Date.now(),
              expiresAt: Date.now() + CACHE_DURATION,
            };
          }

          // Find the prediction that matches the selected date
          const selectedDate = availableDates[dayIndex];
          const matchingPrediction = predictionResults?.find((pred) => {
            const predDate = pred.sunset_time.includes("T")
              ? pred.sunset_time.split("T")[0]
              : pred.sunset_time;
            return predDate === selectedDate;
          });

          return {
            markerId: marker.id,
            prediction: matchingPrediction ?? null,
            fromCache: false,
          };
        } catch (error) {
          console.error(
            `❌ Error fetching prediction for marker ${marker.id}:`,
            error,
          );
          throw error;
        }
      }),
    );

    return results.map((result, index) => {
      if (result.status === "fulfilled") {
        return result.value;
      } else {
        console.error(
          `❌ Marker ${index + 1} prediction rejected:`,
          result.reason,
        );
        return {
          markerId: markers[index]?.id ?? "",
          prediction: null,
          fromCache: false,
          error: result.reason as string,
        };
      }
    });
  },
);

export const mapSlice = createSlice({
  name: "map",
  initialState,
  reducers: {
    setMarkers: (state, action: { payload: MapMarker[] }) => {
      state.markers = action.payload;
      state.predictions = {};
      state.loadingStates = {};
      state.isCalculating = false;
      state.dayStats = null;
    },
    addMarker: (state, action: { payload: { lat: number; lng: number } }) => {
      // Only add if we have less than 5 markers
      if (state.markers.length < 5) {
        const newMarker: MapMarker = {
          lat: action.payload.lat,
          lng: action.payload.lng,
          id: `marker-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
        };
        state.markers.push(newMarker);

        // Save to localStorage
        saveToLocalStorage("sunset-app-markers", state.markers);
      }
    },
    removeMarker: (state, action: { payload: string }) => {
      const markerId = action.payload;
      state.markers = state.markers.filter((marker) => marker.id !== markerId);
      // Clean up associated data
      delete state.predictions[markerId];
      delete state.loadingStates[markerId];

      // Save to localStorage
      saveToLocalStorage("sunset-app-markers", state.markers);
      saveToLocalStorage("sunset-app-predictions", state.predictions);
    },
    clearAllMarkers: (state) => {
      state.markers = [];
      state.predictions = {};
      state.loadingStates = {};
      state.isCalculating = false;
      state.dayStats = null;

      saveToLocalStorage("sunset-app-markers", []);
      saveToLocalStorage("sunset-app-predictions", {});
    },
    setSelectedDayIndex: (state, action: { payload: number }) => {
      state.selectedDayIndex = action.payload;
    },
    setCurrentLocation: (
      state,
      action: { payload: { lat: number; lng: number; name?: string } },
    ) => {
      const { lat, lng, name } = action.payload;
      const coordinates = { lat, lng };

      // Reject non-locations at the persistence boundary. Callers hold "no
      // location yet" as {0,0}, and without this guard that sentinel gets
      // stored as if it were a real place — then rehydrates as a truthy object
      // that passes `if (location)` checks, populating the search bar while the
      // map correctly refuses to render it. The cookie writer already validated;
      // localStorage did not, which is how the two drifted apart.
      if (!isValidLocation(coordinates)) {
        return;
      }

      state.currentLocation = coordinates;

      // Save to localStorage
      saveToLocalStorage("sunset-app-last-location", coordinates);
      saveBrowserLocationPreference(coordinates);

      // Only touch the name when one is provided. Nameless dispatches (e.g. map
      // pans) must NOT wipe a previously-resolved name to null, or a reload
      // would lose the location label and depend on a fresh reverse-geocode.
      if (name !== undefined) {
        state.currentLocationName = name;
        saveToLocalStorage(LOCATION_NAME_STORAGE_KEY, name);
      }
    },
    setCurrentLocationName: (state, action: { payload: string }) => {
      state.currentLocationName = action.payload;
      saveToLocalStorage(LOCATION_NAME_STORAGE_KEY, action.payload);
    },
    resetMap: (state) => {
      state.markers = [];
      state.predictions = {};
      state.loadingStates = {};
      state.isCalculating = false;
      state.availableDates = [];
      state.selectedDayIndex = 0;
      state.currentLocation = null;
      state.currentLocationName = null;
      state.isRateLimited = false;
      state.rateLimitMessage = "";
      state.cachedLocations = [];
      clearBrowserLocationPreference();
    },
    clearRateLimit: (state) => {
      state.isRateLimited = false;
      state.rateLimitMessage = "";
    },
    // Add cache management actions
    clearCache: (state) => {
      Object.keys(apiCache).forEach((key) => delete apiCache[key]);
      state.cachedLocations = [];
    },
    // Hydrate state from localStorage after client-side mount
    hydrateFromLocalStorage: (state) => {
      if (typeof window !== "undefined") {
        const savedMarkers =
          (loadFromLocalStorage("sunset-app-markers") as MapMarker[]) || [];
        const savedLocation = loadFromLocalStorage(
          "sunset-app-last-location",
        ) as {
          lat: number;
          lng: number;
        } | null;
        const savedPredictions =
          (loadFromLocalStorage("sunset-app-predictions") as Record<
            string,
            Prediction | null
          >) || {};
        const savedLocationName = loadFromLocalStorage(
          LOCATION_NAME_STORAGE_KEY,
        ) as string | null;

        // Storage written before the guard above could hold {0,0}. Drop it on
        // read and clear the key, so an already-corrupted browser self-heals on
        // the next load instead of needing the cache cleared by hand.
        const isUsableLocation =
          savedLocation !== null && isValidLocation(savedLocation);

        if (savedLocation !== null && !isUsableLocation) {
          try {
            localStorage.removeItem("sunset-app-last-location");
            // Drop the name with it. An orphaned name is precisely the state
            // that made the search bar disagree with the map, so leaving it
            // behind would preserve the seed of the same bug.
            localStorage.removeItem(LOCATION_NAME_STORAGE_KEY);
          } catch {
            // Storage unavailable — the in-memory rejection below still holds.
          }
        }

        state.markers = savedMarkers;
        state.currentLocation = isUsableLocation ? savedLocation : null;
        // The name is only meaningful next to real coordinates; keeping it
        // alone is what made the search bar disagree with the map.
        state.currentLocationName = isUsableLocation ? savedLocationName : null;
        state.predictions = savedPredictions;
      }
    },
  },
  extraReducers: (builder) => {
    builder
      // Handle fetchMarkerPrediction
      .addCase(fetchMarkerPrediction.pending, (state, action) => {
        const { markerId } = action.meta.arg;
        state.loadingStates[markerId] = true;
        state.isCalculating = true;
      })
      .addCase(fetchMarkerPrediction.fulfilled, (state, action) => {
        const { markerId, prediction, fromCache } = action.payload;
        state.predictions[markerId] = prediction;
        state.loadingStates[markerId] = false;

        // Track cached locations
        if (fromCache) {
          const { lat, lng } = action.meta.arg;
          const cacheKey = createCacheKey(lat, lng);
          if (!state.cachedLocations.includes(cacheKey)) {
            state.cachedLocations.push(cacheKey);
          }
        }

        // Check if all markers are done loading
        const allMarkersLoaded = state.markers.every(
          (marker) => !state.loadingStates[marker.id],
        );
        if (allMarkersLoaded) {
          state.isCalculating = false;
        }
      })
      .addCase(fetchMarkerPrediction.rejected, (state, action) => {
        const { markerId } = action.meta.arg;
        state.predictions[markerId] = null;
        state.loadingStates[markerId] = false;

        // Check if it's a rate limit error
        if (action.error.message?.includes("429")) {
          state.isRateLimited = true;
          state.rateLimitMessage =
            "Too many requests! Please wait a moment before trying again.";
        }

        // Check if all markers are done loading
        const allMarkersLoaded = state.markers.every(
          (marker) => !state.loadingStates[marker.id],
        );
        if (allMarkersLoaded) {
          state.isCalculating = false;
        }
      })
      // Handle batch predictions
      .addCase(fetchBatchPredictions.pending, (state) => {
        state.isCalculating = true;
      })
      .addCase(fetchBatchPredictions.fulfilled, (state, action) => {
        action.payload.forEach((result) => {
          if (result.prediction !== undefined && "markerId" in result) {
            state.predictions[result.markerId] = result.prediction;
            state.loadingStates[result.markerId] = false;

            if (result.fromCache) {
              if (!state.cachedLocations.includes(result.markerId)) {
                state.cachedLocations.push(result.markerId);
              }
            }
          }
        });
        state.isCalculating = false;

        // Recompute aggregate stats across all markers that have predictions
        const resolved = Object.values(state.predictions).filter(
          (p): p is Prediction => p !== null,
        );
        state.dayStats = resolved.length >= 2 ? aggregateScores(resolved) : null;

        saveToLocalStorage("sunset-app-predictions", state.predictions);
      })
      .addCase(fetchBatchPredictions.rejected, (state, action) => {
        console.error("❌ fetchBatchPredictions.rejected:", action.error);
        state.isCalculating = false;
        if (action.error.message?.includes("429")) {
          state.isRateLimited = true;
          state.rateLimitMessage =
            "Too many requests! Please wait a moment before trying again.";
        }
      })
      // Handle fetchAvailableDates
      .addCase(fetchAvailableDates.fulfilled, (state, action) => {
        state.availableDates = action.payload;
        // Clear rate limit when successful
        state.isRateLimited = false;
        state.rateLimitMessage = "";
      })
      .addCase(fetchAvailableDates.rejected, (state, action) => {
        // Check if it's a rate limit error
        if (action.error.message?.includes("429")) {
          state.isRateLimited = true;
          state.rateLimitMessage =
            "Too many requests! Please wait a moment before trying again.";
        }
      });
  },
});

export const {
  setMarkers,
  addMarker,
  removeMarker,
  clearAllMarkers,
  setSelectedDayIndex,
  setCurrentLocation,
  setCurrentLocationName,
  resetMap,
  clearRateLimit,
  clearCache,
  hydrateFromLocalStorage,
} = mapSlice.actions;

export default mapSlice.reducer;
