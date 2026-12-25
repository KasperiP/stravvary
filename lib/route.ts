// Like-for-like detail against the previous run on the same route: where along
// the way the time was gained or lost, and whether the weather was different.
//
// Pure functions, no I/O. Both facts are gated: a pace difference spread evenly
// over the run, or similar weather, is not a finding and is left out.

import { sum } from './num.js';
import type { StravaActivity, StravaSplit } from './strava.js';
import {
  formatWeatherLine,
  parseWeatherLine,
  type PastWeather,
  type WeatherSummary,
} from './weather.js';

/** Trailing partial splits shorter than this are too noisy to compare. */
const MIN_SPLIT_DISTANCE_M = 400;
const QUARTERS = 4;
/** Quarter deltas must differ from each other this much (s/km) to be reported. */
const MIN_QUARTER_SPREAD_S_PER_KM = 20;
/** Weather counts as different past either of these, or when only one was wet. */
const MIN_TEMP_DIFF_C = 8;
const MIN_WIND_DIFF_MS = 4;

export interface SameRouteDetail {
  /**
   * This run's pace minus the previous one's in each quarter of the route,
   * s/km (negative = faster now).
   */
  pace_delta_by_quarter_s_per_km?: number[];
  /** The previous run's weather, only when clearly different from today's. */
  last_weather?: PastWeather;
}

/** Compare `current` to `previous`, the detailed activity of the last match. */
export function compareSameRoute(
  current: StravaActivity,
  previous: StravaActivity,
  weather: WeatherSummary | null,
): SameRouteDetail {
  const out: SameRouteDetail = {};
  const quarters = quarterDeltas(current.splits_metric, previous.splits_metric);
  if (quarters) out.pace_delta_by_quarter_s_per_km = quarters;

  const then = parseWeatherLine(previous.description);
  // Round-trip today's weather through the same line so both sides are equal
  // in rounding and wording.
  const today = weather ? parseWeatherLine(formatWeatherLine(weather)) : null;
  if (then && today && weatherDiffers(today, then)) out.last_weather = then;
  return out;
}

function quarterDeltas(
  current?: StravaSplit[],
  previous?: StravaSplit[],
): number[] | null {
  const a = usableSplits(current);
  const b = usableSplits(previous);
  // Pair by kilometre, so both runs cover the same stretch of the route.
  const n = Math.min(a.length, b.length);
  if (n < QUARTERS) return null;

  const deltas: number[] = [];
  for (let q = 0; q < QUARTERS; q++) {
    const from = Math.round((q * n) / QUARTERS);
    const to = Math.round(((q + 1) * n) / QUARTERS);
    deltas.push(
      Math.round(secPerKm(a.slice(from, to)) - secPerKm(b.slice(from, to))),
    );
  }
  const spread = Math.max(...deltas) - Math.min(...deltas);
  return spread >= MIN_QUARTER_SPREAD_S_PER_KM ? deltas : null;
}

function usableSplits(splits: StravaSplit[] = []): StravaSplit[] {
  return splits.filter(
    (s) =>
      (s.distance ?? 0) >= MIN_SPLIT_DISTANCE_M && (s.moving_time ?? 0) > 0,
  );
}

function secPerKm(splits: StravaSplit[]): number {
  const time = sum(splits.map((s) => s.moving_time ?? 0));
  const dist = sum(splits.map((s) => s.distance ?? 0));
  return (time / dist) * 1000;
}

function weatherDiffers(a: PastWeather, b: PastWeather): boolean {
  return (
    Math.abs(a.temperature_c - b.temperature_c) >= MIN_TEMP_DIFF_C ||
    Math.abs(a.wind_ms - b.wind_ms) >= MIN_WIND_DIFF_MS ||
    a.dry !== b.dry
  );
}
