import { useState } from "react";
import {
  ArrowLeft,
  Cloud,
  CloudRain,
  Droplets,
  Eye,
  Gauge,
  Hourglass,
  Lightbulb,
  MapPin,
  Wind,
} from "lucide-react";
import { TbSunset2 } from "react-icons/tb";
import { BsSunset } from "react-icons/bs";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "~/components/ui/tooltip";
import WeatherDisplay from "~/components/weatherDisplay";
import { formatDate, formatTime } from "~/lib/time/helper";
import { type Prediction } from "~/lib/sunset/type";
import {
  getAirQuality,
  getSunsetRecommendation,
  type AirQualitySummary,
} from "~/lib/sunset/airQuality";

interface PredictionCardProps {
  prediction: Prediction;
  onMapClick: () => void;
  getScoreGradient: (score: number) => { color: string; saturation: number };
  truncateScore: (score: number) => string;
  /** True for the single standout evening in the current forecast set. */
  isTopPick?: boolean;
}

export default function PredictionCard({
  prediction,
  onMapClick,
  getScoreGradient,
  truncateScore,
  isTopPick = false,
}: PredictionCardProps) {
  const [isDetailed, setIsDetailed] = useState(false);
  const scoreGradient = getScoreGradient(prediction.score);
  const summary = getPredictionSummary(prediction.score);
  const airQuality = getAirQuality(prediction);
  const recommendation = getSunsetRecommendation(prediction);

  function handleClick() {
    if (isDetailed) {
      onMapClick();
      return;
    }

    setIsDetailed(true);
  }

  function handleBackClick(event: React.MouseEvent) {
    event.stopPropagation();
    setIsDetailed(false);
  }

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <article
          className={`nf-card relative flex h-[400px] cursor-pointer flex-col overflow-hidden transition-all duration-300 hover:-translate-y-0.5 hover:shadow-md group-hover:opacity-70 hover:!opacity-100 ${
            isDetailed ? "ring-2 ring-[#a6532d]" : ""
          }`}
          onClick={handleClick}
        >
          <div
            className={`absolute inset-x-0 top-0 z-10 h-1.5 bg-gradient-to-r ${scoreGradient.color}`}
            style={{ filter: `saturate(${scoreGradient.saturation}%)` }}
          />

          <div className="shrink-0 border-b border-[#eee0d0] px-4 pb-3 pt-5 dark:border-[#38322d]">
            <div className="flex items-center justify-between gap-2">
              <div className="text-sm font-black">
                {formatDate(prediction.sunset_time)}
              </div>
              {isTopPick ? (
                <span className="inline-flex items-center gap-1 rounded-full bg-[#a6532d] px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-white">
                  <TbSunset2 className="h-3 w-3" />
                  Top pick
                </span>
              ) : null}
            </div>
            <div className="mt-1 text-xs text-muted-foreground">{summary}</div>
          </div>

          {!isDetailed ? (
            <div className="flex min-h-0 flex-1 flex-col justify-between p-4">
              <div className="flex items-center justify-between gap-4">
                <WeatherDisplay weatherCode={prediction.weather_code} />
                <div className="flex min-w-32 flex-col items-center rounded-md bg-[#f5eee5] px-4 py-5 dark:bg-white/10">
                  <TbSunset2 className="mb-3 h-12 w-12 text-[#a6532d] dark:text-[#f0a36d]" />
                  <span className="text-4xl font-black">
                    {truncateScore(prediction.score)}%
                  </span>
                  <ScoreRangeBar
                    score={prediction.score}
                    confidence={prediction.scores.confidence}
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2 pt-5 text-sm">
                <TimeMetric
                  icon={<Hourglass className="h-4 w-4" />}
                  label="Golden hour"
                  value={formatTime(prediction.golden_hour.start)}
                />
                <TimeMetric
                  icon={<BsSunset className="h-4 w-4" />}
                  label="Sunset"
                  value={formatTime(prediction.sunset_time)}
                />
              </div>

              <ColourReadChip airQuality={airQuality} />
            </div>
          ) : (
            <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-4">
              <div className="mb-2 flex justify-end">
                <button
                  type="button"
                  onClick={handleBackClick}
                  className="flex items-center gap-1 text-xs font-semibold text-muted-foreground transition-colors hover:text-foreground"
                >
                  <ArrowLeft className="h-3 w-3" />
                  Back
                </button>
              </div>

              <div>
                <RecommendationBanner recommendation={recommendation} />

                <div className="mb-2 mt-3 text-xs font-bold uppercase text-muted-foreground">
                  Forecast signals
                </div>
                <div className="grid grid-cols-2 gap-2 text-xs">
                  <SignalMetric
                    icon={<Cloud className="h-3.5 w-3.5" />}
                    label="Cloud"
                    weight="38%"
                    value={`${prediction.scores.cloudCoverage}%`}
                    detail={`${prediction.cloud_cover.toFixed(0)}% cover`}
                  />
                  <SignalMetric
                    icon={<Wind className="h-3.5 w-3.5" />}
                    label="Air quality"
                    weight="20%"
                    value={`${prediction.scores.particulate}%`}
                    detail={`AQI ${airQuality.aqi}`}
                  />
                  <SignalMetric
                    icon={<Droplets className="h-3.5 w-3.5" />}
                    label="Humidity"
                    weight="13%"
                    value={`${prediction.scores.humidity}%`}
                    detail={`${prediction.humidity.toFixed(0)}% RH`}
                  />
                  <SignalMetric
                    icon={<Eye className="h-3.5 w-3.5" />}
                    label="Visibility"
                    weight="13%"
                    value={`${prediction.scores.visibility}%`}
                    detail={formatVisibility(prediction.visibility)}
                  />
                  <SignalMetric
                    icon={<Gauge className="h-3.5 w-3.5" />}
                    label="Pressure"
                    weight="8%"
                    value={`${prediction.scores.pressure}%`}
                    detail={`${prediction.surface_pressure.toFixed(0)} hPa`}
                  />
                  <SignalMetric
                    icon={<CloudRain className="h-3.5 w-3.5" />}
                    label="Rain gate"
                    weight="gate"
                    value={`${prediction.scores.precipitation}%`}
                    detail={`${prediction.precipitation_probability.toFixed(0)}% chance`}
                  />
                </div>

                <AirQualityPanel airQuality={airQuality} />

                <div className="mt-2 flex items-center justify-between text-[11px] text-muted-foreground">
                  <span>Signal agreement</span>
                  <span className="font-semibold">
                    +/-{prediction.scores.confidence} band
                  </span>
                </div>
                {airQuality.healthCaveat ? (
                  <p className="mt-1 text-[11px] leading-snug text-[#8b3d22] dark:text-[#f0a36d]">
                    {airQuality.healthCaveat}
                  </p>
                ) : null}
              </div>

              <div className="mt-3 flex items-center justify-center gap-2 text-xs font-semibold text-muted-foreground">
                <MapPin className="h-3.5 w-3.5" />
                Click again to view on map
              </div>
            </div>
          )}
        </article>
      </TooltipTrigger>
      <TooltipContent>
        <p>
          {isDetailed
            ? "Click to view this prediction on the map"
            : "Click to inspect the forecast signals"}
        </p>
      </TooltipContent>
    </Tooltip>
  );
}

function TimeMetric({
  icon,
  label,
  value,
}: {
  icon: React.ReactNode;
  label: string;
  value: string;
}) {
  return (
    <div className="rounded-md bg-[#f5eee5] p-3 dark:bg-white/10">
      <div className="mb-1 flex items-center gap-1.5 text-xs font-semibold text-[#8b3d22] dark:text-[#f0a36d]">
        {icon}
        {label}
      </div>
      <div className="font-black">{value}</div>
    </div>
  );
}

function SignalMetric({
  icon,
  label,
  value,
  detail,
  weight,
}: {
  icon: React.ReactNode;
  label: string;
  value: string;
  detail: string;
  /** Optional weight-in-score annotation, e.g. "38%" or "gate". */
  weight?: string;
}) {
  return (
    <div className="rounded-md bg-[#f5eee5] p-3 dark:bg-white/10">
      <div className="flex items-center justify-between gap-1">
        <div className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
          {icon}
          <span className="truncate">{label}</span>
        </div>
        {weight ? (
          <span className="shrink-0 rounded-full bg-black/5 px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide text-muted-foreground dark:bg-white/10">
            {weight}
          </span>
        ) : null}
      </div>
      <div className="mt-1 text-base font-black">{value}</div>
      <div className="text-[11px] text-muted-foreground">{detail}</div>
    </div>
  );
}

function ColourReadChip({ airQuality }: { airQuality: AirQualitySummary }) {
  return (
    <div className="mt-3 flex items-center gap-2 rounded-md bg-[#f5eee5] px-3 py-2 text-xs dark:bg-white/10">
      <span
        className="h-2 w-2 flex-shrink-0 rounded-full"
        style={{ backgroundColor: airQuality.category.color }}
        aria-hidden="true"
      />
      <span className="font-semibold text-[#8b3d22] dark:text-[#f0a36d]">
        {airQuality.effectLabel}
      </span>
    </div>
  );
}

function RecommendationBanner({
  recommendation,
}: {
  recommendation: ReturnType<typeof getSunsetRecommendation>;
}) {
  return (
    <div className="rounded-md border border-[#eee0d0] bg-[#faf5ee] p-3 dark:border-[#38322d] dark:bg-white/5">
      <div className="flex items-start gap-2">
        <Lightbulb className="mt-0.5 h-3.5 w-3.5 flex-shrink-0 text-[#a6532d] dark:text-[#f0a36d]" />
        <div>
          <div className="text-xs font-black">{recommendation.headline}</div>
          {recommendation.driver ? (
            <div className="mt-1 text-[11px] leading-snug text-muted-foreground">
              <span className="font-semibold text-[#3f7d5a]">Driver:</span>{" "}
              {recommendation.driver}
            </div>
          ) : null}
          {recommendation.limiter ? (
            <div className="mt-0.5 text-[11px] leading-snug text-muted-foreground">
              <span className="font-semibold text-[#b0533a]">Watch:</span>{" "}
              {recommendation.limiter}
            </div>
          ) : null}
          <div className="mt-1 text-[11px] leading-snug text-foreground/80">
            {recommendation.tip}
          </div>
        </div>
      </div>
    </div>
  );
}

function AirQualityPanel({ airQuality }: { airQuality: AirQualitySummary }) {
  return (
    <div className="mt-2 rounded-md bg-[#f5eee5] p-3 dark:bg-white/10">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <Wind className="h-3.5 w-3.5" />
          Air quality
        </div>
        <span
          className="rounded-full px-2 py-0.5 text-[10px] font-bold text-white"
          style={{ backgroundColor: airQuality.category.color }}
        >
          AQI {airQuality.aqi} · {airQuality.category.label}
        </span>
      </div>
      <div className="mt-1.5 flex items-center gap-3 text-[11px] text-muted-foreground">
        <span>
          PM2.5 <span className="font-semibold text-foreground">{airQuality.pm2_5.toFixed(0)}</span>
        </span>
        <span>
          PM10 <span className="font-semibold text-foreground">{airQuality.pm10.toFixed(0)}</span>
        </span>
        <span className="text-[10px]">µg/m³</span>
      </div>
      <div className="mt-1 text-[11px] leading-snug text-[#8b3d22] dark:text-[#f0a36d]">
        {airQuality.effectLabel}
      </div>
    </div>
  );
}

function ScoreRangeBar({
  score,
  confidence,
}: {
  score: number;
  confidence: number;
}) {
  const low = Math.max(0, score - confidence);
  const high = Math.min(100, score + confidence);

  return (
    <div className="mt-2 w-28">
      <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-black/10 dark:bg-white/15">
        <div
          className="absolute h-full bg-[#a6532d]/40 dark:bg-white/50"
          style={{ left: `${low}%`, width: `${high - low}%` }}
        />
        <div
          className="absolute h-full w-0.5 bg-[#253f3d] dark:bg-white"
          style={{ left: `${score}%` }}
        />
      </div>
      <div className="mt-0.5 text-center text-[10px] text-muted-foreground">
        +/-{confidence}
      </div>
    </div>
  );
}

function formatVisibility(visibility: number): string {
  if (visibility >= 1000) {
    return `${(visibility / 1000).toFixed(1)} km`;
  }

  return `${visibility.toFixed(0)} m`;
}

function getPredictionSummary(score: number): string {
  if (score >= 78) {
    return "Strong chase candidate";
  }

  if (score >= 60) {
    return "Worth scouting";
  }

  if (score >= 42) {
    return "Conditional light";
  }

  return "Low-confidence sunset";
}
