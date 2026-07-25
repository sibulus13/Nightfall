import {
  useState,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  type CSSProperties,
} from "react";
import {
  APIProvider,
  Map,
  AdvancedMarker,
  type MapCameraChangedEvent,
  type MapMouseEvent,
} from "@vis.gl/react-google-maps";
import { useSelector, useDispatch } from "react-redux";
import {
  addMarker,
  removeMarker,
  clearAllMarkers,
  fetchBatchPredictions,
  setCurrentLocation,
} from "~/lib/map/mapSlice";
import type { RootState, AppDispatch } from "~/lib/store";
import type { ScoreStats } from "~/lib/sunset/type";
import { Button } from "~/components/ui/button";
import { useMapData } from "~/hooks/useMapData";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import {
  Aperture,
  Binoculars,
  Camera,
  Check,
  ChevronDown,
  Eye,
  Footprints,
  Landmark,
  MapPin,
  Mountain,
  Play,
  Plus,
  Sparkles,
  Sunset,
  Trees,
  Trash2,
  Waves,
  type LucideIcon,
} from "lucide-react";
import CelestialIndicators from "./celestialIndicators";
import CyclingLoader from "./cyclingLoader";
import { PhaseTimeline, type Phase } from "./phaseTimeline";
import { getPhaseWindows, type PhaseWindows } from "~/lib/sunset/phaseWindows";
import { bearingToCompass } from "~/lib/sunset/bearing";
import type { SunsetSpot, SunsetSpotResponse } from "~/types/sunsetSpot";

interface SunsetMapProps {
  initialLocation?: {
    lat: number;
    lng: number;
  };
  zoomLevel?: number;
  minZoom?: number;
  maxZoom?: number;
  onLocationChange?: (location: { lat: number; lng: number }) => void;
}

const mapContainerStyle = {
  width: "100%",
  height: "100%",
};

const SUNSET_SPOT_RADIUS_METERS = 20000;
const SUNSET_SPOT_LIMIT = 12;
const SUNSET_SPOT_CACHE_TTL_MS = 15 * 60 * 1000;
const SUNSET_SPOT_CACHE_KEY_PREFIX = "sunset-app-spot-cache-v3";
// Cache bucket size. Snap the search center to a uniform grid this many metres
// wide so a revisit/reload within one cell reuses the cached result. Kept small
// so it only dedupes near-identical centers — a coarse bucket would otherwise
// swallow a coverage-triggered re-fetch and return stale same-cell recs.
const SPOT_CACHE_CELL_METERS = 250;
const METERS_PER_DEGREE_LAT = 111_320;
const MAP_SETTLE_DELAY_MS = 400;
// Recompute based on the recommendation CLUSTER, not raw viewport counts.
// The "core" is the tight circle around the recs' centroid holding this
// fraction of them (outliers trimmed)...
const CORE_CLUSTER_FRACTION = 0.8;
// ...and we keep the current recs while at least this fraction of that core is
// still inside the viewport — i.e. recompute once >15% of the core has left.
const CORE_RETENTION_THRESHOLD = 0.78;
// Selected spot marker sits above all others so its detail card isn't covered.
const SELECTED_SPOT_Z_INDEX = 1000;
// Must match the .nf-spot-enter animation duration in globals.css — the flag is
// cleared after this so filter/selection re-renders don't replay the fade.
const SPOT_ENTER_ANIMATION_MS = 420;

/**
 * `replace` swaps the whole set (a new search area, or a cache hit).
 * `merge` layers the refined pass on top of the foundational one, so extra
 * recommendations appear additively instead of re-rendering the map.
 */
type SpotApplyMode = "replace" | "merge";

interface SunsetSpotCacheEntry {
  expiresAt: number;
  data: SunsetSpotResponse;
}

type SpotFilterGroup = "phases" | "locationTypes" | "features";

interface ActiveSpotFilters {
  phases: string[];
  locationTypes: string[];
  features: string[];
}

/** Wrap a longitude into the valid [-180, 180] range. */
function normalizeLongitude(lng: number): number {
  return ((((lng + 180) % 360) + 360) % 360) - 180;
}

const SunsetMap: React.FC<SunsetMapProps> = ({
  initialLocation,
  zoomLevel = 10,
  minZoom = 3,
  maxZoom = 18,
  onLocationChange,
}) => {
  const [center, setCenter] = useState(initialLocation);
  const [queryCenter, setQueryCenter] = useState(initialLocation);
  const [currentZoom, setCurrentZoom] = useState(zoomLevel);
  const [sunsetSpots, setSunsetSpots] = useState<SunsetSpot[]>([]);
  const [selectedSpotId, setSelectedSpotId] = useState<string | null>(null);
  const [isLoadingSpots, setIsLoadingSpots] = useState(false);
  const [isRefiningSpots, setIsRefiningSpots] = useState(false);
  const [enteringSpotIds, setEnteringSpotIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [spotError, setSpotError] = useState<string | null>(null);
  const [activeSpotFilters, setActiveSpotFilters] =
    useState<ActiveSpotFilters>({
      phases: [],
      locationTypes: [],
      features: [],
    });
  // Phase filter (from the timeline). Kept by key so the map can match on
  // spot.bestPhase without the label round-trip the pill filters use.
  const [selectedPhase, setSelectedPhase] = useState<Phase | null>(null);
  const mapSettleTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  // Latest recommendations, readable inside the debounced map-settle callback
  // without re-binding the map event handler on every spot change.
  const sunsetSpotsRef = useRef(sunsetSpots);
  useEffect(() => {
    sunsetSpotsRef.current = sunsetSpots;
  }, [sunsetSpots]);
  const dispatch = useDispatch<AppDispatch>();

  // Get markers from Redux store
  const markers = useSelector((state: RootState) => state.map.markers);
  const {
    isCalculating,
    selectedDayIndex,
    predictions,
    dayStats,
    currentLocationName,
  } = useSelector((state: RootState) => state.map);

  // Use map data hook for date options and day selection
  const { dateOptions, updateSelectedDay, availableDates } = useMapData({
    initialLocation,
  });
  const availableSpotFilters = useMemo(
    () => getAvailableSpotFilters(sunsetSpots),
    [sunsetSpots],
  );
  // The spots the map emphasizes (others dim). Computed over the whole set so a
  // phase can always surface ≥1 location: within the pill-filtered pool, a phase
  // emphasizes every spot that considers it its best phase PLUS the single
  // highest-scoring spot for that phase — so no phase is ever empty. Pills alone
  // emphasize their matches (each pill is derived from ≥1 spot, so never empty).
  const emphasizedSpotIds = useMemo(() => {
    const pool = hasActiveSpotFilters(activeSpotFilters)
      ? sunsetSpots.filter((spot) => doesSpotMatchFilters(spot, activeSpotFilters))
      : sunsetSpots;

    if (selectedPhase === null) {
      return new Set(pool.map((spot) => spot.id));
    }
    if (pool.length === 0) {
      return new Set<string>();
    }
    // Guaranteed pick: the best-scoring spot for this phase in the pool.
    const bestForPhase = pool.reduce((best, spot) =>
      spot.phaseScores[selectedPhase] > best.phaseScores[selectedPhase]
        ? spot
        : best,
    );
    return new Set(
      pool
        .filter(
          (spot) =>
            spot.bestPhase === selectedPhase || spot.id === bestForPhase.id,
        )
        .map((spot) => spot.id),
    );
  }, [sunsetSpots, activeSpotFilters, selectedPhase]);
  const matchedSpotCount = emphasizedSpotIds.size;

  // Function to get gradient background based on prediction score (matching predictions tab)
  const getScoreGradient = useCallback((score: number) => {
    const baseColors = ["from-orange-300 via-pink-400 to-purple-500"];
    const saturation = score; // Use score directly for saturation
    return { color: `${baseColors[0]}`, saturation: saturation };
  }, []);

  // Helper function to get prediction for the currently selected day
  const getPredictionForSelectedDay = useCallback(
    (markerId: string) => {
      const prediction = predictions[markerId];
      if (!prediction) {
        return null; // No prediction exists
      }

      // Check if the prediction is for the currently selected day
      if (dateOptions.length > 0 && dateOptions[selectedDayIndex]) {
        const selectedDate = dateOptions[selectedDayIndex].dateString;
        const predictionDate = prediction.sunset_time.includes("T")
          ? prediction.sunset_time.split("T")[0]
          : prediction.sunset_time;

        if (predictionDate === selectedDate) {
          return prediction; // Valid prediction for selected day
        }
      }

      return null; // Prediction exists but not for selected day
    },
    [predictions, dateOptions, selectedDayIndex],
  );

  // Helper function to check if a marker needs prediction for the selected day
  const markerNeedsPrediction = useCallback(
    (markerId: string) => {
      return getPredictionForSelectedDay(markerId) === null;
    },
    [getPredictionForSelectedDay],
  );

  // Handle generate predictions
  const handleGeneratePredictions = useCallback(() => {
    if (markers.length > 0) {
      const markersNeedingPredictions = markers.filter((marker) =>
        markerNeedsPrediction(marker.id),
      );

      if (markersNeedingPredictions.length > 0) {
        void dispatch(
          fetchBatchPredictions({
            markers: markersNeedingPredictions,
            dayIndex: selectedDayIndex,
            availableDates: availableDates,
          }),
        );
      }
    }
  }, [
    markers,
    selectedDayIndex,
    dispatch,
    markerNeedsPrediction,
    availableDates,
  ]);

  // Note: Removed auto-refresh when day changes - predictions only generate on button click

  // Get sunset time from any existing prediction for the selected day
  const getSunsetTimeForSelectedDay = useCallback(() => {
    if (markers.length === 0 || !dateOptions[selectedDayIndex])
      return undefined;

    // Get sunset time from the first marker's prediction for the selected day
    const firstMarker = markers[0];
    if (firstMarker) {
      const prediction = getPredictionForSelectedDay(firstMarker.id);
      return prediction?.sunset_time;
    }
    return undefined;
  }, [markers, dateOptions, selectedDayIndex, getPredictionForSelectedDay]);

  // Absolute clock windows per sunset phase, for the searched location on the
  // selected day. Tied to the day picker rather than hardcoded to today, so
  // planning tomorrow's shoot shows tomorrow's times — it just defaults to
  // today because that is the default selection.
  const phaseWindows = useMemo(() => {
    if (!queryCenter) {
      return null;
    }

    const selectedDateString = dateOptions[selectedDayIndex]?.dateString;
    const date = selectedDateString ? new Date(selectedDateString) : new Date();

    if (Number.isNaN(date.getTime())) {
      return null;
    }

    return getPhaseWindows(
      date,
      queryCenter.lat,
      normalizeLongitude(queryCenter.lng),
    );
  }, [queryCenter, dateOptions, selectedDayIndex]);

  // Update center when initialLocation changes
  useEffect(() => {
    if (initialLocation) {
      setCenter(initialLocation);
      setQueryCenter(initialLocation);
    }
  }, [initialLocation]);

  const applySunsetSpotResponse = useCallback(
    (data: SunsetSpotResponse, mode: SpotApplyMode = "replace") => {
      const incoming = data.candidates.map(normalizeSunsetSpot);
      const currentSpots = sunsetSpotsRef.current;
      // Progressive disclosure: the refined pass adds to the foundational set
      // rather than swapping it out. Spots already on screen keep their marker
      // (refreshed with the refined scores); genuinely new spots are appended
      // and flagged so they can fade in.
      const nextSpots =
        mode === "merge" ? mergeSunsetSpots(currentSpots, incoming) : incoming;

      if (mode === "merge") {
        const currentIds = new Set(currentSpots.map((spot) => spot.id));
        const arrivingIds = incoming
          .filter((spot) => !currentIds.has(spot.id))
          .map((spot) => spot.id);

        if (arrivingIds.length > 0) {
          setEnteringSpotIds(new Set(arrivingIds));
        }
      }

      sunsetSpotsRef.current = nextSpots;
      setSunsetSpots(nextSpots);
      setActiveSpotFilters((currentFilters) =>
        pruneActiveSpotFilters(currentFilters, nextSpots),
      );
      setSelectedSpotId((currentSelectedSpotId) => {
        if (
          currentSelectedSpotId &&
          nextSpots.some((spot) => spot.id === currentSelectedSpotId)
        ) {
          return currentSelectedSpotId;
        }

        return null;
      });
    },
    [],
  );

  // Clear the enter flags once the animation has played, so later re-renders
  // (filter toggles, selection) don't replay it.
  useEffect(() => {
    if (enteringSpotIds.size === 0) {
      return;
    }

    const timeout = setTimeout(
      () => setEnteringSpotIds(new Set()),
      SPOT_ENTER_ANIMATION_MS,
    );

    return () => clearTimeout(timeout);
  }, [enteringSpotIds]);

  useEffect(() => {
    const center = queryCenter;
    if (!center) {
      return;
    }

    const cacheKey = getSunsetSpotCacheKey(center);

    // Instant cache hit — apply synchronously with no debounce and no loading
    // flash, so revisiting a nearby area (or toggling back to the map tab)
    // reuses the same recommendations immediately instead of re-fetching.
    const cachedResponse = getCachedSunsetSpotResponse(cacheKey);
    if (cachedResponse) {
      applySunsetSpotResponse(cachedResponse);
      setIsLoadingSpots(false);
      setIsRefiningSpots(false);
      setSpotError(null);
      return;
    }

    const abortController = new AbortController();
    const signal = abortController.signal;

    const fetchSpots = async (
      includeTerrain: boolean,
    ): Promise<SunsetSpotResponse> => {
      const searchParams = new URLSearchParams({
        lat: String(center.lat),
        // Normalize at the API boundary too — guarantees a valid lon regardless
        // of how queryCenter was set (map pans can wrap past 180).
        lon: String(normalizeLongitude(center.lng)),
        radiusMeters: String(SUNSET_SPOT_RADIUS_METERS),
        limit: String(SUNSET_SPOT_LIMIT),
        terrain: String(includeTerrain),
      });
      const response = await fetch(
        `/api/locations/sunset-spots?${searchParams.toString()}`,
        { signal },
      );
      if (!response.ok) {
        throw new Error("Unable to load sunset spots");
      }
      return (await response.json()) as SunsetSpotResponse;
    };

    const loadSpots = async () => {
      setIsLoadingSpots(true);
      setSpotError(null);

      // New location → drop the previous location's spots so the card + map
      // pins show a loading state instead of stale recommendations that no
      // longer match where we're searching.
      setSunsetSpots([]);
      sunsetSpotsRef.current = [];
      setSelectedSpotId(null);
      setIsRefiningSpots(false);
      setEnteringSpotIds(new Set());

      // Phase 1 — the foundational set: ranked on durable place facts alone
      // (no terrain), so it is stable and paints as soon as it lands.
      let fastSucceeded = false;
      try {
        const fast = await fetchSpots(false);
        if (signal.aborted) return;
        applySunsetSpotResponse(fast, "replace");
        setIsLoadingSpots(false);
        setIsRefiningSpots(true);
        fastSucceeded = true;
      } catch {
        if (signal.aborted) return;
        // fall through to the full request as the primary attempt
      }

      // Phase 2 — terrain-refined scores, merged into the foundational set so
      // additional spots fade in rather than replacing what is already shown.
      try {
        const full = await fetchSpots(true);
        if (signal.aborted) return;
        setCachedSunsetSpotResponse(cacheKey, full);
        applySunsetSpotResponse(full, fastSucceeded ? "merge" : "replace");
      } catch (error) {
        if (signal.aborted) return;
        if (!fastSucceeded) {
          console.error("Error loading sunset spots:", error);
          setSunsetSpots([]);
          setSelectedSpotId(null);
          setSpotError("Could not load nearby sunset spots.");
        }
        // else: keep the fast results — terrain refine is best-effort.
      } finally {
        if (!signal.aborted) {
          setIsLoadingSpots(false);
          setIsRefiningSpots(false);
        }
      }
    };

    // Small coalescing debounce only — map pans are already debounced by the
    // settle timer, so this just absorbs React's double-render on mount.
    const timeout = setTimeout(() => void loadSpots(), 200);

    return () => {
      clearTimeout(timeout);
      abortController.abort();
    };
  }, [applySunsetSpotResponse, queryCenter]);

  // Helper function to calculate distance between two points
  const getDistance = (
    lat1: number,
    lng1: number,
    lat2: number,
    lng2: number,
  ) => haversineMeters(lat1, lng1, lat2, lng2);

  // Handle map clicks to add/remove markers
  const handleMapClick = useCallback(
    (event: MapMouseEvent) => {
      // Prevent default behavior and stop propagation
      if (event.domEvent) {
        event.domEvent.preventDefault();
        event.domEvent.stopPropagation();
      }

      if (!event.detail?.latLng) {
        return;
      }

      const clickedLat = event.detail.latLng.lat;
      const clickedLng = event.detail.latLng.lng;

      // Check if click is near an existing marker (within ~100 meters for easier removal)
      const nearbyMarker = markers.find(
        (marker) =>
          getDistance(marker.lat, marker.lng, clickedLat, clickedLng) < 100,
      );

      if (nearbyMarker) {
        // Remove the nearby marker
        dispatch(removeMarker(nearbyMarker.id));
      } else if (markers.length < 5) {
        // Add new marker if we have less than 5
        dispatch(addMarker({ lat: clickedLat, lng: clickedLng }));
      }

      // Clicking empty map space closes any open spot popup
      setSelectedSpotId(null);
    },
    [markers, dispatch],
  );

  const toggleSelectedSpot = useCallback((spotId: string) => {
    setSelectedSpotId((currentSelectedSpotId) =>
      currentSelectedSpotId === spotId ? null : spotId,
    );
  }, []);

  const addSpotToMarkers = useCallback(
    (spot: SunsetSpot) => {
      if (markers.length < 5) {
        dispatch(addMarker({ lat: spot.latitude, lng: spot.longitude }));
      }
    },
    [dispatch, markers.length],
  );

  const onBoundsChanged = useCallback(
    (event: MapCameraChangedEvent) => {
      const nextZoom = event.detail.zoom;
      // Keep the RAW longitude for the map's own state so the controlled center
      // matches where the user actually dragged (normalizing here snapped the
      // map back and broke panning). Longitude is wrapped into [-180,180] only
      // at the API boundaries (spots fetch + geocode).
      const nextCenter = event.detail.center
        ? {
            lat: event.detail.center.lat,
            lng: event.detail.center.lng,
          }
        : null;
      const nextBounds = event.detail.bounds ?? null;

      if (nextZoom) {
        setCurrentZoom(nextZoom);
      }

      // Update the center state when user drags the map
      if (!nextCenter) {
        return;
      }

      setCenter(nextCenter);

      if (mapSettleTimeoutRef.current) {
        clearTimeout(mapSettleTimeoutRef.current);
      }

      mapSettleTimeoutRef.current = setTimeout(() => {
        // Recompute based on the recommendation CLUSTER, not the raw viewport
        // count. Establish the core circle that holds CORE_CLUSTER_FRACTION of
        // the recs (outliers trimmed), then keep the current recs while at least
        // CORE_RETENTION_THRESHOLD of that core is still inside the viewport.
        // This accounts for how the recs actually cluster — panning off the
        // dense area re-fetches even if a stray outlier lingers in view.
        const core = nextBounds
          ? computeCoreCluster(sunsetSpotsRef.current, CORE_CLUSTER_FRACTION)
          : null;
        if (core && nextBounds) {
          const retainedInView = core.spots.filter((spot) =>
            pointInBounds(spot.latitude, spot.longitude, nextBounds),
          ).length;
          if (retainedInView / core.count >= CORE_RETENTION_THRESHOLD) {
            return;
          }
        }

        setQueryCenter(nextCenter);
        dispatch(setCurrentLocation(nextCenter));

        if (onLocationChange) {
          onLocationChange(nextCenter);
        }
      }, MAP_SETTLE_DELAY_MS);
    },
    [onLocationChange, dispatch],
  );

  useEffect(() => {
    return () => {
      if (mapSettleTimeoutRef.current) {
        clearTimeout(mapSettleTimeoutRef.current);
      }
    };
  }, []);

  return (
    <div className="flex flex-col gap-4 lg:grid lg:h-[calc(100vh-6rem)] lg:grid-cols-[minmax(0,1fr)_400px] lg:grid-rows-[minmax(0,1fr)] lg:gap-4 lg:overflow-hidden">
      {/* RIGHT RAIL — DOM-first so selectables sit ABOVE the map on mobile; moves to the right column on desktop. Scrolls internally so the outer frame stays one viewport. */}
      <div className="flex min-h-0 flex-col gap-3 lg:order-2 lg:h-full lg:overflow-y-auto lg:pr-1">
        {/* Compact controls (markers / day / Predict / Clear) */}
        <div className="nf-panel p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            {/* Day Selector */}
            <div className="flex items-center">
            {dateOptions.length > 0 ? (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="outline" className="min-w-[160px]">
                    {dateOptions[selectedDayIndex]?.label ?? "Select Day"}
                    <ChevronDown className="ml-2 h-4 w-4" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start">
                  {dateOptions.map((option) => (
                    <DropdownMenuItem
                      key={option.index}
                      onClick={() => {
                        updateSelectedDay(option.index);
                      }}
                      className={
                        selectedDayIndex === option.index ? "bg-accent" : ""
                      }
                    >
                      {option.label}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            ) : (
              <div className="min-w-[160px]" /> // Placeholder to maintain layout
            )}
          </div>

          {/* Action Buttons - Right Side */}
          <div className="flex items-center gap-2">
            <Button
              onClick={handleGeneratePredictions}
              disabled={markers.length === 0 || isCalculating}
              size="sm"
              className="flex items-center gap-2"
            >
              <Play className="h-4 w-4" />
              {isCalculating
                ? "Calculating..."
                : markers.length > 0 &&
                    markers.every((marker) => !markerNeedsPrediction(marker.id))
                  ? "Complete"
                  : "Predict"}
            </Button>

            {markers.length > 0 && (
              <Button
                onClick={() => dispatch(clearAllMarkers())}
                variant="outline"
                disabled={isCalculating}
                size="sm"
                className="flex items-center gap-2"
              >
                <Trash2 className="h-4 w-4" />
                Clear
              </Button>
            )}
          </div>
          </div>
          <p className="mt-2 text-sm text-muted-foreground">
            Tap the map to place markers (up to 5); tap a marker to remove it ·{" "}
            {markers.length}/5 placed
          </p>
        </div>

        {/* Aggregate banner — once ≥2 markers have predictions */}
        {dayStats && <DayStatsBanner stats={dayStats} />}

        {/* One filter card — phase timeline + location/scene filters. The MAP is
            the output: matches are highlighted, non-matches dim. */}
        <SunsetSpotsPanel
          locationName={currentLocationName}
          availableFilters={availableSpotFilters}
          activeFilters={activeSpotFilters}
          selectedPhase={selectedPhase}
          phaseWindows={phaseWindows}
          matchCount={matchedSpotCount}
          totalCount={sunsetSpots.length}
          isLoading={isLoadingSpots}
          isRefining={isRefiningSpots}
          error={spotError}
          onToggleFilter={(group, value) => {
            setActiveSpotFilters((currentFilters) =>
              toggleSpotFilter(currentFilters, group, value),
            );
          }}
          onTogglePhase={(phase) =>
            setSelectedPhase((current) => (current === phase ? null : phase))
          }
          onClearFilters={() => {
            setActiveSpotFilters({
              phases: [],
              locationTypes: [],
              features: [],
            });
            setSelectedPhase(null);
          }}
        />
      </div>

      {/* MAP (output) — main column on desktop (h-full), below the rail on mobile */}
      <div className="nf-panel overflow-hidden lg:order-1 lg:h-full">
        <div className="relative h-[52vh] min-h-[320px] bg-[#fffaf2] dark:bg-[#211f1c] lg:h-full">
        <APIProvider apiKey={process.env.NEXT_PUBLIC_GOOGLE_MAPS_API_KEY ?? ""}>
          <Map
            style={mapContainerStyle}
            center={center}
            zoom={currentZoom}
            minZoom={minZoom}
            maxZoom={maxZoom}
            // "cooperative": page scroll passes through the map; the map only
            // zooms on ctrl/⌘ + scroll (or two-finger), so it can't trap the
            // page scroll. Dragging still pans.
            gestureHandling={"cooperative"}
            disableDefaultUI={false}
            scrollwheel={true}
            onBoundsChanged={onBoundsChanged}
            onClick={handleMapClick}
            mapId="sunset-map"
            clickableIcons={false}
            disableDoubleClickZoom={true}
          >
            {markers.map((marker, index) => {
              const prediction = getPredictionForSelectedDay(marker.id);
              const markerNumber = index + 1;
              const gradient = prediction
                ? getScoreGradient(prediction.score)
                : { color: "from-gray-400 to-gray-500", saturation: 100 };

              // Create custom gradient marker
              const customMarker = (
                <div
                  className="relative flex h-10 w-10 cursor-pointer items-center justify-center"
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    dispatch(removeMarker(marker.id));
                  }}
                >
                  {/* Gradient marker background */}
                  <div
                    className={`absolute inset-0 rounded-full bg-gradient-to-r ${gradient.color} shadow-lg`}
                    style={{
                      filter: `saturate(${gradient.saturation}%)`,
                    }}
                  />

                  {/* White border */}
                  <div className="absolute inset-0.5 rounded-full bg-white" />

                  {/* Inner gradient circle */}
                  <div
                    className={`absolute inset-1 rounded-full bg-gradient-to-r ${gradient.color}`}
                    style={{
                      filter: `saturate(${gradient.saturation}%)`,
                    }}
                  />

                  {/* Score or marker number */}
                  <div className="pointer-events-none relative z-10 flex flex-col items-center justify-center text-white">
                    {prediction ? (
                      <>
                        <div className="text-xs font-bold leading-none">
                          {Math.round(prediction.score)}
                        </div>
                        <div className="text-[8px] leading-none opacity-90">
                          #{markerNumber}
                        </div>
                      </>
                    ) : (
                      <div className="text-sm font-bold">{markerNumber}</div>
                    )}
                  </div>

                  {/* Drop shadow pointer */}
                  <div
                    className={`absolute -bottom-1 left-1/2 h-2 w-2 -translate-x-1/2 rotate-45 bg-gradient-to-r ${gradient.color} pointer-events-none shadow-lg`}
                    style={{
                      filter: `saturate(${gradient.saturation}%)`,
                    }}
                  />
                </div>
              );

              return (
                <AdvancedMarker
                  key={marker.id}
                  position={{ lat: marker.lat, lng: marker.lng }}
                  onClick={() => {
                    dispatch(removeMarker(marker.id));
                  }}
                >
                  {customMarker}
                </AdvancedMarker>
              );
            })}

            {sunsetSpots.map((spot) => {
              const isSelected = spot.id === selectedSpotId;
              // With a spot selected, spotlight just that one; otherwise
              // spotlight the filter + phase matches. Non-emphasized markers dim
              // (stay on the map for context) rather than disappear, so you can
              // tell which spots the filter/selection picked out.
              const isEmphasized =
                selectedSpotId !== null
                  ? isSelected
                  : emphasizedSpotIds.has(spot.id);
              const isDimmed = !isEmphasized;

              return (
                <AdvancedMarker
                  key={spot.id}
                  position={{ lat: spot.latitude, lng: spot.longitude }}
                  onClick={() => toggleSelectedSpot(spot.id)}
                  // Selected marker on top (its popup mustn't be covered);
                  // dimmed markers sink below the emphasized ones.
                  zIndex={
                    isSelected
                      ? SELECTED_SPOT_Z_INDEX
                      : isDimmed
                        ? 1
                        : 100
                  }
                >
                  <SunsetSpotMarker
                    spot={spot}
                    isSelected={isSelected}
                    isDimmed={isDimmed}
                    isEntering={enteringSpotIds.has(spot.id)}
                    canAddMarker={markers.length < 5}
                    onAddSpot={addSpotToMarkers}
                    // Marker in the upper half of the map → open the popup
                    // downward so it isn't clipped by the top edge.
                    openDownward={center ? spot.latitude > center.lat : false}
                  />
                </AdvancedMarker>
              );
            })}
          </Map>
        </APIProvider>

        {/* Celestial Indicators */}
        {center && dateOptions[selectedDayIndex] && (
          <CelestialIndicators
            center={center}
            selectedDate={dateOptions[selectedDayIndex].dateString}
            sunsetTime={getSunsetTimeForSelectedDay()}
          />
        )}
        </div>
      </div>
    </div>
  );
};

function SunsetSpotMarker({
  spot,
  isSelected,
  isDimmed,
  isEntering,
  canAddMarker,
  onAddSpot,
  openDownward,
}: {
  spot: SunsetSpot;
  isSelected: boolean;
  isDimmed: boolean;
  /** Arrived with the refined pass — fades up instead of popping in. */
  isEntering: boolean;
  canAddMarker: boolean;
  onAddSpot: (spot: SunsetSpot) => void;
  openDownward: boolean;
}) {
  const MarkerIcon = getSpotMarkerIcon(spot);
  const notableQuality = getSpotMarkerLabel(spot);
  const visibleBadges = spot.qualificationBadges.slice(0, 2);

  return (
    <div
      className={`relative flex flex-col items-center transition-opacity duration-300 ${
        isDimmed ? "opacity-30 hover:opacity-100" : "opacity-100"
      } ${isEntering ? "nf-spot-enter" : ""}`}
    >
      <div
        className={`flex h-10 w-10 items-center justify-center rounded-full border-2 bg-gradient-to-br from-orange-400 via-pink-500 to-purple-600 text-white shadow-lg transition-transform ${
          isSelected
            ? "scale-125 border-white ring-4 ring-pink-300/55"
            : "border-white/85"
        }`}
        title={notableQuality}
      >
        <MarkerIcon className="h-5 w-5" aria-hidden="true" />
      </div>
      <div className="h-2 w-2 -translate-y-1 rotate-45 border-b border-r border-white/80 bg-pink-500 shadow-sm" />

      {isSelected && (
        <div
          className={`absolute left-1/2 z-30 w-60 max-w-[80vw] -translate-x-1/2 rounded-md border border-[#e5c0ae] bg-[#fffaf4] p-3 text-[#231b17] shadow-xl dark:border-[#5b4037] dark:bg-[#221a20] dark:text-[#f8ede7] ${
            openDownward ? "top-full mt-2" : "bottom-full mb-2"
          }`}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
          }}
        >
          <div className="flex items-start gap-2">
            <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-gradient-to-br from-orange-400 via-pink-500 to-purple-600 text-white">
              <MarkerIcon className="h-4 w-4" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <div className="truncate text-sm font-semibold">{spot.name}</div>
              <div className="mt-0.5 text-xs text-[#665047] dark:text-[#d9c6bd]">
                {notableQuality} · {getPhaseLabel(spot.bestPhase)}
              </div>
            </div>
          </div>

          {visibleBadges.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {visibleBadges.map((badge) => (
                <span
                  key={badge}
                  className="rounded-full bg-[#f2dfd5] px-2 py-0.5 text-xs font-semibold text-[#5d3028] dark:bg-white/10 dark:text-[#f3d4ca]"
                >
                  {badge}
                </span>
              ))}
            </div>
          )}

          <div className="mt-2 text-xs text-[#665047] dark:text-[#d9c6bd]">
            Arrive by {formatSpotTime(spot.goldenHour.arriveBy)}
          </div>

          {/* Belt of Venus suitability — anti-solar (eastern) rose arch */}
          <div className="mt-2 rounded-md border border-pink-200/70 bg-pink-50/70 p-2 dark:border-pink-400/25 dark:bg-pink-400/10">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-pink-700 dark:text-pink-300">
                Belt of Venus
              </span>
              <span className="text-xs font-semibold text-pink-700 dark:text-pink-300">
                {Math.round(spot.phaseScores.beltOfVenus)}/100
              </span>
            </div>
            <div className="mt-0.5 text-xs text-[#7a4a3c] dark:text-[#f0c2b0]">
              Look {bearingToCompass(spot.viewingDirections.antisolarAzimuthDegrees)}
            </div>
            <div className="mt-1 text-xs leading-snug text-[#8a6a5c] dark:text-[#d9b3a6]">
              The rosy arch appears opposite the sunset — wants a clear eastern
              horizon.
            </div>
          </div>

          <button
            type="button"
            disabled={!canAddMarker}
            onClick={() => onAddSpot(spot)}
            className="mt-3 inline-flex w-full items-center justify-center gap-1.5 rounded-md bg-[#2a171d] px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-[#4c2634] disabled:cursor-not-allowed disabled:opacity-55 dark:bg-[#ffd1ad] dark:text-[#21120d]"
            title={canAddMarker ? "Add this spot to predictions" : "Marker limit reached"}
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            {canAddMarker ? "Add to predictions" : "Marker limit reached"}
          </button>
        </div>
      )}
    </div>
  );
}

function SunsetSpotsPanel({
  locationName,
  availableFilters,
  activeFilters,
  selectedPhase,
  phaseWindows,
  matchCount,
  totalCount,
  isLoading,
  isRefining,
  error,
  onToggleFilter,
  onTogglePhase,
  onClearFilters,
}: {
  locationName: string | null;
  availableFilters: ActiveSpotFilters;
  activeFilters: ActiveSpotFilters;
  selectedPhase: Phase | null;
  phaseWindows: PhaseWindows | null;
  matchCount: number;
  totalCount: number;
  isLoading: boolean;
  isRefining: boolean;
  error: string | null;
  onToggleFilter: (group: SpotFilterGroup, value: string) => void;
  onTogglePhase: (phase: Phase) => void;
  onClearFilters: () => void;
}) {
  const hasFilters =
    hasActiveSpotFilters(activeFilters) || selectedPhase !== null;

  return (
    <aside className="nf-panel p-3">
      <div className="mb-3 flex items-center justify-between gap-3">
        <div>
          <h3 className="flex items-center gap-2 text-sm font-semibold">
            <Camera className="h-4 w-4 shrink-0 text-orange-500" />
            <span className="truncate">
              {locationName ? `Best sunset spots · ${locationName}` : "Best sunset spots"}
            </span>
          </h3>
          {/* While refining, keep the count of what is already usable and say
              more is coming — the foundational set is not a loading state. */}
          <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
            {isLoading ? (
              "Scanning nearby…"
            ) : isRefining ? (
              <>
                <span className="nf-pulse-dot" aria-hidden="true" />
                <span>
                  {totalCount} nearby · checking terrain for more
                </span>
              </>
            ) : hasFilters ? (
              `${matchCount} of ${totalCount} highlighted on the map`
            ) : (
              `${totalCount} nearby · tap a marker to open it`
            )}
          </p>
        </div>
        {hasFilters && (
          <button
            type="button"
            onClick={onClearFilters}
            className="shrink-0 rounded-full border border-border px-2 py-0.5 text-xs font-medium text-muted-foreground hover:text-foreground"
          >
            Clear
          </button>
        )}
      </div>

      {isLoading && (
        <div className="mb-3">
          <CyclingLoader />
        </div>
      )}

      <div className="mb-3">
        <div className="mb-1 text-xs font-semibold uppercase text-muted-foreground">
          Sunset phase
        </div>
        <PhaseTimeline
          selectedPhase={selectedPhase}
          onSelectPhase={onTogglePhase}
          phaseWindows={phaseWindows}
        />
      </div>

      {(availableFilters.locationTypes.length > 0 ||
        availableFilters.features.length > 0) && (
        <div className="mb-3 space-y-2">
          <SpotFilterSection
            title="Location type"
            group="locationTypes"
            options={availableFilters.locationTypes}
            activeOptions={activeFilters.locationTypes}
            onToggleFilter={onToggleFilter}
          />
          <SpotFilterSection
            title="Scene qualities"
            group="features"
            options={availableFilters.features}
            activeOptions={activeFilters.features}
            onToggleFilter={onToggleFilter}
          />
        </div>
      )}

      {error && (
        <div className="mt-3 rounded-md border border-amber-200 bg-amber-50 p-2 text-xs text-amber-900">
          {error}
        </div>
      )}

      <p className="mt-3 rounded-md border border-dashed border-[#dfc7b6] bg-white/45 p-2 text-xs text-muted-foreground dark:border-white/10 dark:bg-white/5">
        Matches are highlighted on the map — tap a marker to open it, then add
        promising places to run predictions.
      </p>
    </aside>
  );
}

// Icon + hue for a filter option, matched by keyword, so each tag reads at a
// glance and carries colour in both selected and unselected states.
const FILTER_VISUALS: Array<{ match: RegExp; icon: LucideIcon; rgb: string }> = [
  {
    match: /water|beach|inlet|bay|reflection|marina|pier|harbou?r|lake|river|ocean|sea|coast/,
    icon: Waves,
    rgb: "59, 130, 246",
  },
  {
    match: /vantage|elevat|mountain|hill|ridge|cliff|summit|peak|high/,
    icon: Mountain,
    rgb: "139, 92, 246",
  },
  {
    match: /west|horizon|exposure|open|sunset|sky/,
    icon: Sunset,
    rgb: "249, 115, 22",
  },
  {
    match: /park|garden|natural|trail|forest|green|meadow/,
    icon: Trees,
    rgb: "34, 197, 94",
  },
  {
    match: /foreground|interest|reference|composition|scene|variety|contrast|photo/,
    icon: Camera,
    rgb: "236, 72, 153",
  },
  {
    match: /viewpoint|lookout|overlook|view|vista/,
    icon: Eye,
    rgb: "20, 184, 166",
  },
];
const DEFAULT_FILTER_VISUAL = { icon: MapPin, rgb: "148, 163, 184" };

function getFilterVisual(label: string): { icon: LucideIcon; rgb: string } {
  const lower = label.toLowerCase();
  return (
    FILTER_VISUALS.find((visual) => visual.match.test(lower)) ??
    DEFAULT_FILTER_VISUAL
  );
}

function SpotFilterSection({
  title,
  group,
  options,
  activeOptions,
  onToggleFilter,
}: {
  title: string;
  group: SpotFilterGroup;
  options: string[];
  activeOptions: string[];
  onToggleFilter: (group: SpotFilterGroup, value: string) => void;
}) {
  if (options.length === 0) {
    return null;
  }

  return (
    <div>
      <div className="mb-1 text-xs font-semibold uppercase text-muted-foreground">
        {title}
      </div>
      <div className="flex flex-wrap gap-1.5">
        {options.map((option) => {
          const isActive = activeOptions.includes(option);
          const { icon: OptionIcon, rgb } = getFilterVisual(option);

          // Colours live in CSS vars so :hover/:active Tailwind classes can
          // change the background (an inline backgroundColor would out-specify
          // them). --pf resting fill · --pfh hover fill · --pb border/ring.
          const pillStyle = {
            "--pf": isActive ? `rgb(${rgb})` : `rgba(${rgb}, 0.1)`,
            "--pfh": isActive ? `rgb(${rgb})` : `rgba(${rgb}, 0.2)`,
            "--pb": isActive ? `rgb(${rgb})` : `rgba(${rgb}, 0.35)`,
            "--pbh": isActive ? `rgb(${rgb})` : `rgba(${rgb}, 0.7)`,
            "--pr": `rgb(${rgb})`,
            color: isActive ? "#fff" : undefined,
          } as CSSProperties;

          return (
            <button
              key={option}
              type="button"
              onClick={() => onToggleFilter(group, option)}
              aria-pressed={isActive}
              style={pillStyle}
              className={`group inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium bg-[color:var(--pf)] border-[color:var(--pb)] transition-all duration-150 hover:bg-[color:var(--pfh)] hover:border-[color:var(--pbh)] hover:-translate-y-px hover:shadow-sm active:translate-y-0 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--pr)] focus-visible:ring-offset-1 focus-visible:ring-offset-background motion-reduce:transition-none motion-reduce:hover:translate-y-0 ${
                isActive ? "shadow-sm" : ""
              }`}
            >
              <OptionIcon
                className="h-3 w-3 shrink-0 transition-transform group-hover:scale-110"
                style={{ color: isActive ? "#fff" : `rgb(${rgb})` }}
                aria-hidden="true"
              />
              {option}
              {isActive && (
                <Check className="h-3 w-3 shrink-0" aria-hidden="true" />
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function formatSpotTime(value: string): string {
  return new Date(value).toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
  });
}

function getAvailableSpotFilters(spots: SunsetSpot[]): ActiveSpotFilters {
  return {
    phases: getTopFilterValues(spots.flatMap(getSpotPhaseFilters), 8),
    locationTypes: getTopFilterValues(spots.map(getLocationTypeFilter), 8),
    features: getTopFilterValues(spots.flatMap(getSceneQualityFilters), 10),
  };
}

function getTopFilterValues(values: string[], limit: number): string[] {
  const counts = new globalThis.Map<string, number>();

  values
    .filter((value) => value.length > 0)
    .forEach((value) => counts.set(value, (counts.get(value) ?? 0) + 1));

  return Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([value]) => value);
}

function getSpotPhaseFilters(spot: SunsetSpot): string[] {
  return Array.from(
    new Set([
      normalizeFilterLabel(getPhaseLabel(spot.bestPhase)),
      ...spot.recommendedFor.map(normalizeFilterLabel),
    ]),
  );
}

function getLocationTypeFilter(spot: SunsetSpot): string {
  return normalizeFilterLabel(spot.kind);
}

function getSceneQualityFilters(spot: SunsetSpot): string[] {
  const phaseLabels = new Set(getSpotPhaseFilters(spot));
  const locationType = getLocationTypeFilter(spot);

  return Array.from(
    new Set(
      [...spot.qualificationBadges, ...spot.searchTags]
        .map(normalizeFilterLabel)
        .filter(
          (tag) =>
            tag.length > 0 && tag !== locationType && !phaseLabels.has(tag),
        ),
    ),
  ).slice(0, 8);
}

function doesSpotMatchFilters(
  spot: SunsetSpot,
  activeFilters: ActiveSpotFilters,
): boolean {
  return (
    matchesAnyFilter(getSpotPhaseFilters(spot), activeFilters.phases) &&
    matchesAnyFilter([getLocationTypeFilter(spot)], activeFilters.locationTypes) &&
    matchesAnyFilter(getSceneQualityFilters(spot), activeFilters.features)
  );
}

function matchesAnyFilter(values: string[], activeValues: string[]): boolean {
  if (activeValues.length === 0) {
    return true;
  }

  return activeValues.some((activeValue) => values.includes(activeValue));
}

function hasActiveSpotFilters(activeFilters: ActiveSpotFilters): boolean {
  return (
    activeFilters.phases.length > 0 ||
    activeFilters.locationTypes.length > 0 ||
    activeFilters.features.length > 0
  );
}

function toggleSpotFilter(
  activeFilters: ActiveSpotFilters,
  group: SpotFilterGroup,
  value: string,
): ActiveSpotFilters {
  const currentValues = activeFilters[group];
  const nextValues = currentValues.includes(value)
    ? currentValues.filter((currentValue) => currentValue !== value)
    : [...currentValues, value];

  return {
    ...activeFilters,
    [group]: nextValues,
  };
}

function pruneActiveSpotFilters(
  activeFilters: ActiveSpotFilters,
  spots: SunsetSpot[],
): ActiveSpotFilters {
  const availableFilters = getAvailableSpotFilters(spots);

  return {
    phases: activeFilters.phases.filter((phase) =>
      availableFilters.phases.includes(phase),
    ),
    locationTypes: activeFilters.locationTypes.filter((locationType) =>
      availableFilters.locationTypes.includes(locationType),
    ),
    features: activeFilters.features.filter((feature) =>
      availableFilters.features.includes(feature),
    ),
  };
}

function normalizeFilterLabel(value: string): string {
  return value
    .replaceAll("_", " ")
    .replaceAll("-", " ")
    .trim()
    .replace(/\s+/g, " ")
    .replace(/\b\w/g, (match) => match.toUpperCase());
}

/**
 * Unions the refined pass into the spots already on screen. Existing spots are
 * updated in place (refined scores, terrain-backed badges) so their marker
 * never unmounts; spots the refined pass no longer returns are kept rather than
 * yanked off the map mid-session.
 */
function mergeSunsetSpots(
  currentSpots: SunsetSpot[],
  incomingSpots: SunsetSpot[],
): SunsetSpot[] {
  // NB: `Map` here is the google-maps component, not the global — key by record.
  const incomingById: Record<string, SunsetSpot> = {};
  incomingSpots.forEach((spot) => {
    incomingById[spot.id] = spot;
  });

  const updatedCurrent = currentSpots.map(
    (spot) => incomingById[spot.id] ?? spot,
  );
  const currentIds = new Set(currentSpots.map((spot) => spot.id));

  return [
    ...updatedCurrent,
    ...incomingSpots.filter((spot) => !currentIds.has(spot.id)),
  ];
}

function normalizeSunsetSpot(spot: SunsetSpot): SunsetSpot {
  const legacySpot = spot as SunsetSpot & {
    phaseScores?: SunsetSpot["phaseScores"];
    bestPhase?: SunsetSpot["bestPhase"];
    recommendedFor?: SunsetSpot["recommendedFor"];
    viewingDirections?: SunsetSpot["viewingDirections"];
  };
  const phaseScores = legacySpot.phaseScores ?? {
    goldenHour: spot.viewQualityScore,
    sunDisk: spot.westwardViewScore,
    beltOfVenus: spot.viewQualityScore,
    civilTwilight: spot.scenicScore,
    blueHour: spot.viewQualityScore,
  };

  return {
    ...spot,
    phaseScores,
    bestPhase: legacySpot.bestPhase ?? getBestPhaseFromScores(phaseScores),
    recommendedFor:
      legacySpot.recommendedFor?.length > 0
        ? legacySpot.recommendedFor
        : [getPhaseLabel(getBestPhaseFromScores(phaseScores))],
    viewingDirections: legacySpot.viewingDirections ?? {
      sunsetAzimuthDegrees: 270,
      antisolarAzimuthDegrees: 90,
      sideLightAzimuthDegrees: [180, 0],
    },
  };
}

function getBestPhaseFromScores(
  phaseScores: SunsetSpot["phaseScores"],
): SunsetSpot["bestPhase"] {
  return (Object.entries(phaseScores).sort((a, b) => b[1] - a[1])[0]?.[0] ??
    "goldenHour") as SunsetSpot["bestPhase"];
}

function getPhaseLabel(phase: SunsetSpot["bestPhase"]): string {
  const labels: Record<SunsetSpot["bestPhase"], string> = {
    goldenHour: "golden hour",
    sunDisk: "sun disk",
    beltOfVenus: "Belt of Venus",
    civilTwilight: "civil twilight",
    blueHour: "blue hour",
  };

  return labels[phase];
}

function getSpotMarkerIcon(spot: SunsetSpot): typeof Camera {
  const searchableText = [
    spot.kind,
    ...spot.qualificationBadges,
    ...spot.searchTags,
    ...spot.recommendedFor,
    getPhaseLabel(spot.bestPhase),
  ]
    .join(" ")
    .toLowerCase();

  if (/beach|water|river|lake|ocean|pier|reflection/.exec(searchableText)) {
    return Waves;
  }

  if (/mountain|elevation|ridge|hill|lookout|viewpoint/.exec(searchableText)) {
    return Mountain;
  }

  if (/trail|walk|path|hike/.exec(searchableText)) {
    return Footprints;
  }

  if (/park|garden|forest|green/.exec(searchableText)) {
    return Trees;
  }

  if (/lighthouse|landmark|tower|bridge|skyline/.exec(searchableText)) {
    return Landmark;
  }

  if (/venus|twilight|blue hour|purple|pink/.exec(searchableText)) {
    return Sparkles;
  }

  if (/foreground|composition|photo|camera/.exec(searchableText)) {
    return Aperture;
  }

  return Binoculars;
}

function getSpotMarkerLabel(spot: SunsetSpot): string {
  const kind = normalizeFilterLabel(spot.kind);
  const sceneQuality =
    spot.qualificationBadges[0] ?? spot.searchTags[0] ?? "Photo spot";

  return normalizeFilterLabel(sceneQuality || kind);
}

function haversineMeters(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
): number {
  const R = 6371e3; // Earth's radius in metres
  const φ1 = (lat1 * Math.PI) / 180;
  const φ2 = (lat2 * Math.PI) / 180;
  const Δφ = ((lat2 - lat1) * Math.PI) / 180;
  const Δλ = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(Δφ / 2) * Math.sin(Δφ / 2) +
    Math.cos(φ1) * Math.cos(φ2) * Math.sin(Δλ / 2) * Math.sin(Δλ / 2);
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// Is a point inside the map's visible bounds? Longitude may wrap the
// antimeridian (west > east), so handle both cases.
function pointInBounds(
  latitude: number,
  longitude: number,
  bounds: { north: number; south: number; east: number; west: number },
): boolean {
  if (latitude > bounds.north || latitude < bounds.south) {
    return false;
  }
  return bounds.west <= bounds.east
    ? longitude >= bounds.west && longitude <= bounds.east
    : longitude >= bounds.west || longitude <= bounds.east;
}

interface CoreCluster {
  spots: SunsetSpot[];
  count: number;
  centerLat: number;
  centerLng: number;
  radiusMeters: number;
}

// The recommendation "core": the tightest circle around the recs' centroid that
// still holds `fraction` of them. Trimming the scattered outliers means the
// re-fetch trigger tracks where the recs actually concentrate, not a spread
// inflated by one far-flung spot. Returns the core subset + its circle.
function computeCoreCluster(
  spots: SunsetSpot[],
  fraction: number,
): CoreCluster | null {
  if (spots.length === 0) {
    return null;
  }
  const centerLat =
    spots.reduce((sum, spot) => sum + spot.latitude, 0) / spots.length;
  const centerLng =
    spots.reduce((sum, spot) => sum + spot.longitude, 0) / spots.length;
  const byDistance = spots
    .map((spot) => ({
      spot,
      distance: haversineMeters(
        centerLat,
        centerLng,
        spot.latitude,
        spot.longitude,
      ),
    }))
    .sort((a, b) => a.distance - b.distance);
  const coreCount = Math.max(1, Math.ceil(spots.length * fraction));
  const core = byDistance.slice(0, coreCount);
  return {
    spots: core.map((entry) => entry.spot),
    count: core.length,
    centerLat,
    centerLng,
    radiusMeters: core[core.length - 1]?.distance ?? 0,
  };
}

function getSunsetSpotCacheKey(center: { lat: number; lng: number }): string {
  // Snap to a uniform ~1km grid measured in metres (not raw degrees, whose
  // cells distort toward the poles). Longitude metres-per-degree shrink with
  // latitude, so scale the longitude step by cos(lat); clamp near the poles to
  // avoid divide-by-zero.
  const latStep = SPOT_CACHE_CELL_METERS / METERS_PER_DEGREE_LAT;
  const cosLat = Math.max(Math.cos((center.lat * Math.PI) / 180), 0.01);
  const lngStep = SPOT_CACHE_CELL_METERS / (METERS_PER_DEGREE_LAT * cosLat);
  const snappedLat = Math.round(center.lat / latStep) * latStep;
  const snappedLng = Math.round(center.lng / lngStep) * lngStep;
  return [
    SUNSET_SPOT_CACHE_KEY_PREFIX,
    snappedLat.toFixed(4),
    snappedLng.toFixed(4),
    SUNSET_SPOT_RADIUS_METERS,
    SUNSET_SPOT_LIMIT,
  ].join(":");
}

function getCachedSunsetSpotResponse(
  cacheKey: string,
): SunsetSpotResponse | null {
  try {
    const rawCacheEntry = localStorage.getItem(cacheKey);

    if (!rawCacheEntry) {
      return null;
    }

    const cacheEntry = JSON.parse(rawCacheEntry) as SunsetSpotCacheEntry;

    if (cacheEntry.expiresAt <= Date.now()) {
      localStorage.removeItem(cacheKey);
      return null;
    }

    return cacheEntry.data;
  } catch {
    localStorage.removeItem(cacheKey);
    return null;
  }
}

function setCachedSunsetSpotResponse(
  cacheKey: string,
  data: SunsetSpotResponse,
): void {
  const cacheEntry: SunsetSpotCacheEntry = {
    data,
    expiresAt: Date.now() + SUNSET_SPOT_CACHE_TTL_MS,
  };

  try {
    localStorage.setItem(cacheKey, JSON.stringify(cacheEntry));
  } catch {
    // Best effort only; localStorage can be full or disabled.
  }
}

function DayStatsBanner({ stats }: { stats: ScoreStats }) {
  const low  = Math.max(0, stats.mean - stats.std);
  const high = Math.min(100, stats.mean + stats.std);

  return (
    <div className="rounded-lg border border-white/10 bg-white/5 px-4 py-3 text-sm">
      <div className="mb-2 flex items-center justify-between text-white/70">
        <span>
          Area avg <span className="font-semibold text-white">{stats.mean}%</span>
          {" "}+/-{stats.std}
        </span>
        <span className="text-white/50">
          {stats.count} location{stats.count !== 1 ? "s" : ""}
          {" / "}range {stats.min}-{stats.max}%
        </span>
      </div>
      {/* Linear range bar */}
      <div className="relative h-2 w-full overflow-hidden rounded-full bg-white/10">
        {/* +/-1sigma band */}
        <div
          className="absolute h-full bg-gradient-to-r from-orange-400/60 via-pink-400/70 to-purple-400/60"
          style={{ left: `${low}%`, width: `${high - low}%` }}
        />
        {/* Mean tick */}
        <div
          className="absolute h-full w-0.5 bg-white"
          style={{ left: `${stats.mean}%` }}
        />
      </div>
      <div className="mt-1 flex justify-between text-xs text-white/40">
        <span>0</span>
        <span>50</span>
        <span>100</span>
      </div>
    </div>
  );
}

export default SunsetMap;

