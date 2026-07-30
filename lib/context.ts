// Aggregates recent Strava activity into a compact "training context" so the
// summary model can reason about patterns (weekly load, intensity distribution,
// pace vs. the athlete's own normal) instead of a single isolated workout.
//
// Windows: week_to_date and month_to_date are true calendar periods (Monday /
// 1st, 00:00 in the athlete's local time) and include the current activity, so
// they match the totals the athlete sees on Strava. rolling_28d is the trailing
// 28 days *before* the current activity (excluded), used as the comparison
// baseline. All bucketing runs on local wall-clock time: Strava serializes
// start_date_local with a fake "Z", so Date.parse + UTC getters give naive
// local-time math with no timezone/DST handling.
//
// Pure functions, no I/O. Everything is null-safe because the /athlete/activities
// list returns the lighter SummaryActivity shape — HR, relative effort (suffer
// score) and power are present only when they were actually recorded.

import {
  computeEfficiencyTrend,
  computeLoadRatio,
  type EfficiencyTrend,
  type LoadRatio,
} from './metrics.js';
import { round } from './num.js';
import type { StravaActivity } from './strava.js';

const DAY_MS = 86_400_000;
/** Relative-effort threshold used to classify intensity when HR is unavailable. */
const HIGH_SUFFER_SCORE = 100;
/** Average HR at this share of max ⇒ the session was hard throughout. */
const HARD_AVG_HR_SHARE = 0.85;
/** Peak HR share that can mark a hard session — see `isHighIntensity`. */
const HARD_PEAK_HR_SHARE = 0.95;
/** A peak only counts when the average reached this share too (not an easy run). */
const HARD_PEAK_MIN_AVG_SHARE = 0.78;

export interface WindowStats {
  /** Rolling windows: fixed length. Calendar windows: elapsed days so far (1-based). */
  days: number;
  /** Local date (YYYY-MM-DD) the period started; only set on calendar windows. */
  period_start_local?: string;
  activity_count: number;
  /** Activity count keyed by sport_type. */
  by_sport: Record<string, number>;
  distance_km: number;
  moving_time_h: number;
  elevation_gain_m: number;
  /** Sum of Strava relative effort (suffer_score); null if none recorded. */
  total_relative_effort: number | null;
  /** Sessions classified as hard — see `isHighIntensity`. */
  high_intensity_sessions: number;
}

export interface SportComparison {
  sport_type: string;
  /** How many recent same-sport sessions the baseline averages over. */
  sample_size: number;
  speed_vs_recent_avg_pct: number | null;
  avg_hr_delta_bpm: number | null;
  distance_vs_recent_avg_pct: number | null;
  /** Speed within ±3% of the recent same-sport average. */
  pace_is_typical: boolean | null;
}

export interface TrainingContext {
  /**
   * Measured max HR: the highest max_heartrate observed across the athlete's
   * own recent sessions (including today). A lower bound on the true max —
   * null if no recent session recorded HR.
   */
  hr_max_estimate: number | null;
  /** Athlete's age in whole years, derived from their date of birth, or null. */
  age: number | null;
  /** Age-based max HR estimate (Tanaka: 208 − 0.7 × age), or null. */
  hr_max_age_estimate: number | null;
  /**
   * Max HR to use for zone/intensity reasoning: the higher of the measured
   * peak (`hr_max_estimate`) and the age-based estimate (`hr_max_age_estimate`).
   * Null only when neither is available.
   */
  hr_max_reference: number | null;
  /** Whether the workout being summarized is itself a hard session. */
  current_is_high_intensity: boolean;
  /** Calendar week so far (Mon 00:00 local →), INCLUDING the current activity. */
  week_to_date: WindowStats;
  /** Calendar month so far (1st 00:00 local →), INCLUDING the current activity. */
  month_to_date: WindowStats;
  /** Trailing 28 days before this activity, EXCLUDING it — the baseline window. */
  rolling_28d: WindowStats;
  comparison_same_sport_rolling_28d: SportComparison | null;
  /** Acute:chronic load ratio (7d vs 28d, incl. this activity); null when sparse. */
  load: LoadRatio | null;
  /** This run's aerobic EF vs the recent easy-run baseline; null unless both qualify. */
  efficiency: EfficiencyTrend | null;
}

/** Build the training context for `current` given the athlete's `recent` list. */
export function buildTrainingContext(
  current: StravaActivity,
  recent: StravaActivity[],
  now: Date,
  dob: Date | null = null,
): TrainingContext {
  // Anchor all windows to the current activity's local wall time so every
  // comparison stays in the same (naive local) time frame. Server `now` is an
  // epoch instant and only a fallback when the activity has no timestamp.
  const anchorWallMs = activityWallMs(current) ?? now.getTime();
  const past = recent.filter((a) => a.id !== current.id);

  const inRange = (a: StravaActivity, startMs: number): boolean => {
    const t = activityWallMs(a);
    return t != null && t >= startMs && t <= anchorWallMs;
  };

  const weekStartMs = startOfWeekWallMs(anchorWallMs);
  const monthStartMs = startOfMonthWallMs(anchorWallMs);
  const rolling28 = past.filter((a) => inRange(a, anchorWallMs - 28 * DAY_MS));
  const last7 = [
    ...past.filter((a) => inRange(a, anchorWallMs - 7 * DAY_MS)),
    current,
  ];
  const weekActivities = [
    ...past.filter((a) => inRange(a, weekStartMs)),
    current,
  ];
  const monthActivities = [
    ...past.filter((a) => inRange(a, monthStartMs)),
    current,
  ];

  // Reference HR max for zone/intensity reasoning: the higher of the measured
  // recent peak and an age-based estimate (Tanaka). The age-based value anchors
  // zone classification even when no recent session recorded a near-max HR; the
  // measured peak wins when the athlete has actually gone higher than the formula.
  const hrMaxObserved = estimateHrMax([current, ...rolling28]);
  const age = dob != null ? ageOn(dob, now) : null;
  const hrMaxAge = age != null ? Math.round(208 - 0.7 * age) : null;
  const hrMaxRef = higherOf(hrMaxObserved, hrMaxAge);

  return {
    hr_max_estimate: hrMaxObserved,
    age,
    hr_max_age_estimate: hrMaxAge,
    hr_max_reference: hrMaxRef,
    current_is_high_intensity: isHighIntensity(current, hrMaxRef),
    week_to_date: computeWindow(
      weekActivities,
      elapsedDays(weekStartMs, anchorWallMs),
      hrMaxRef,
      localDateString(weekStartMs),
    ),
    month_to_date: computeWindow(
      monthActivities,
      elapsedDays(monthStartMs, anchorWallMs),
      hrMaxRef,
      localDateString(monthStartMs),
    ),
    rolling_28d: computeWindow(rolling28, 28, hrMaxRef),
    comparison_same_sport_rolling_28d: buildComparison(current, rolling28),
    load: computeLoadRatio(last7, [...rolling28, current]),
    efficiency: computeEfficiencyTrend(current, rolling28, hrMaxRef),
  };
}

// ---------------------------------------------------------------------------

function computeWindow(
  activities: StravaActivity[],
  days: number,
  hrMax: number | null,
  periodStartLocal?: string,
): WindowStats {
  let distance = 0;
  let moving = 0;
  let elevation = 0;
  let effortSum = 0;
  let effortCount = 0;
  let highIntensity = 0;
  const by_sport: Record<string, number> = {};

  for (const a of activities) {
    distance += a.distance ?? 0;
    moving += a.moving_time ?? 0;
    elevation += a.total_elevation_gain ?? 0;
    if (a.suffer_score != null) {
      effortSum += a.suffer_score;
      effortCount++;
    }
    if (isHighIntensity(a, hrMax)) highIntensity++;
    const sport = a.sport_type ?? a.type ?? 'Unknown';
    by_sport[sport] = (by_sport[sport] ?? 0) + 1;
  }

  return {
    days,
    ...(periodStartLocal != null && {
      period_start_local: periodStartLocal,
    }),
    activity_count: activities.length,
    by_sport,
    distance_km: round(distance / 1000, 1),
    moving_time_h: round(moving / 3600, 1),
    elevation_gain_m: Math.round(elevation),
    total_relative_effort: effortCount > 0 ? Math.round(effortSum) : null,
    high_intensity_sessions: highIntensity,
  };
}

/**
 * Classify a session as hard. What makes a session hard is *sustained* effort,
 * so average HR is the primary signal; a peak alone is not enough, because an
 * easy run with one hill, a closing surge or a strap artifact touches a high
 * max without ever being a hard session. A peak therefore only counts when the
 * session average is elevated too (the interval-session shape: near-max reps
 * with jogged recoveries pulling the average down, but not to easy-run level).
 * Falls back to relative effort when HR is missing; unknown → not hard.
 */
function isHighIntensity(a: StravaActivity, hrMax: number | null): boolean {
  if (hrMax != null && hrMax > 0) {
    const avg = a.average_heartrate ?? null;
    const max = a.max_heartrate ?? null;
    if (avg != null && avg >= HARD_AVG_HR_SHARE * hrMax) return true;
    if (
      max != null &&
      max >= HARD_PEAK_HR_SHARE * hrMax &&
      (avg == null || avg >= HARD_PEAK_MIN_AVG_SHARE * hrMax)
    )
      return true;
    // Has HR data but below the thresholds → genuinely not hard.
    if (avg != null || max != null) return false;
  }
  if (a.suffer_score != null) return a.suffer_score >= HIGH_SUFFER_SCORE;
  return false;
}

function estimateHrMax(activities: StravaActivity[]): number | null {
  let max: number | null = null;
  for (const a of activities) {
    if (a.max_heartrate != null && (max == null || a.max_heartrate > max)) {
      max = a.max_heartrate;
    }
  }
  return max;
}

/** Compare the current activity to recent same-sport sessions. */
function buildComparison(
  current: StravaActivity,
  baseline: StravaActivity[],
): SportComparison | null {
  const sport = current.sport_type ?? current.type;
  if (!sport) return null;

  const peers = baseline.filter((a) => (a.sport_type ?? a.type) === sport);
  if (peers.length === 0) return null;

  const avgSpeed = avg(peers.map((a) => a.average_speed));
  const avgHr = avg(peers.map((a) => a.average_heartrate));
  const avgDist = avg(peers.map((a) => a.distance));

  const speed_vs_recent_avg_pct =
    current.average_speed != null && avgSpeed != null && avgSpeed > 0
      ? round((current.average_speed / avgSpeed - 1) * 100, 1)
      : null;
  const avg_hr_delta_bpm =
    current.average_heartrate != null && avgHr != null
      ? Math.round(current.average_heartrate - avgHr)
      : null;
  const distance_vs_recent_avg_pct =
    current.distance != null && avgDist != null && avgDist > 0
      ? round((current.distance / avgDist - 1) * 100, 1)
      : null;
  const pace_is_typical =
    speed_vs_recent_avg_pct != null
      ? Math.abs(speed_vs_recent_avg_pct) <= 3
      : null;

  return {
    sport_type: sport,
    sample_size: peers.length,
    speed_vs_recent_avg_pct,
    avg_hr_delta_bpm,
    distance_vs_recent_avg_pct,
    pace_is_typical,
  };
}

// --- small helpers ---------------------------------------------------------

/**
 * Whole years from `dob` to `on`, adjusted for whether the birthday has passed.
 * Uses UTC fields so it stays consistent with a `new Date("YYYY-MM-DD")` DOB
 * (which parses as UTC midnight), regardless of the host timezone.
 */
function ageOn(dob: Date, on: Date): number {
  let age = on.getUTCFullYear() - dob.getUTCFullYear();
  const monthDelta = on.getUTCMonth() - dob.getUTCMonth();
  if (
    monthDelta < 0 ||
    (monthDelta === 0 && on.getUTCDate() < dob.getUTCDate())
  ) {
    age--;
  }
  return age;
}

/** The larger of two nullable numbers, or whichever is non-null (null if both are). */
function higherOf(a: number | null, b: number | null): number | null {
  if (a == null) return b;
  if (b == null) return a;
  return Math.max(a, b);
}

/**
 * Wall-clock ms for calendar bucketing. Prefers start_date_local — Strava
 * serializes it as local wall time with a fake "Z", so parsing yields a naive
 * local-time frame; all boundary math here stays in that frame via UTC getters.
 */
function activityWallMs(a: StravaActivity): number | null {
  const iso = a.start_date_local ?? a.start_date;
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
}

/** Midnight (00:00) of the wall-frame day containing wallMs. */
function startOfDayWallMs(wallMs: number): number {
  const d = new Date(wallMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

/** Monday 00:00 of the wall-frame week containing wallMs. */
function startOfWeekWallMs(wallMs: number): number {
  const daysSinceMonday = (new Date(wallMs).getUTCDay() + 6) % 7; // Sun=0 → 6
  return startOfDayWallMs(wallMs) - daysSinceMonday * DAY_MS;
}

/** The 1st, 00:00, of the wall-frame month containing wallMs. */
function startOfMonthWallMs(wallMs: number): number {
  const d = new Date(wallMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}

/** Whole elapsed days in a period so far, 1-based (Wednesday of a Mon-start week → 3). */
function elapsedDays(startMs: number, anchorMs: number): number {
  return Math.floor((anchorMs - startMs) / DAY_MS) + 1;
}

/** Wall-frame ms → "YYYY-MM-DD" (the frame is naive-local, so this is the local date). */
function localDateString(wallMs: number): string {
  return new Date(wallMs).toISOString().slice(0, 10);
}

function avg(values: Array<number | undefined>): number | null {
  let sum = 0;
  let count = 0;
  for (const v of values) {
    if (v != null) {
      sum += v;
      count++;
    }
  }
  return count > 0 ? sum / count : null;
}
