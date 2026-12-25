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
import { paceMinPerKm, round } from './num.js';
import type { SameRouteDetail } from './route.js';
import { isRunSport, type StravaActivity } from './strava.js';

const DAY_MS = 86_400_000;
/** Per-run history handed to the model (days before this activity). */
const RECENT_RUNS_DAYS = 10;
/** Same-route match: start points this close (m), distance within ±5 %. */
const SAME_ROUTE_START_M = 300;
const SAME_ROUTE_DISTANCE_TOLERANCE = 0.05;
const SAME_ROUTE_ELEVATION_TOLERANCE = 0.2;
const SAME_ROUTE_ELEVATION_SLACK_M = 15;
/** Pace/HR comparison peers: same sport within ±25 % of this distance. */
const PEER_DISTANCE_TOLERANCE = 0.25;
const MIN_SIMILAR_PEERS = 3;
/** A distance rank is only worth stating among this many same-sport runs. */
const MIN_RANKED_RUNS = 5;
/** Cadence vs the recent average is reported only past this (full steps/min). */
const MIN_CADENCE_DELTA_SPM = 4;
/** "Longest/fastest in N days" is only a milestone past this many days. */
const MIN_MILESTONE_DAYS = 21;
/** "Biggest week in N weeks" needs at least this many smaller prior weeks. */
const MIN_MILESTONE_WEEKS = 4;
const MAX_MILESTONE_WEEKS = 52;
/** Last year's month must hold at least this many run km to be worth passing. */
const MIN_LAST_YEAR_MONTH_KM = 50;
/** "Fastest on this route" must beat at least this many earlier runs on it. */
const MIN_ROUTE_RANK_MATCHES = 3;
/** Average HR further apart than this (bpm) on one route is a sensor fault. */
const MAX_ROUTE_HR_DELTA_BPM = 35;
const MILESTONE_MIN_DISTANCE_M = 10_000;
/** Relative-effort threshold used to classify intensity when HR is unavailable. */
const HIGH_SUFFER_SCORE = 100;
/** Average HR at this share of max ⇒ the session was hard throughout. */
const HARD_AVG_HR_SHARE = 0.85;
/** Peak HR share that can mark a hard session — see `isHighIntensity`. */
const HARD_PEAK_HR_SHARE = 0.95;
/** A peak only counts when the average reached this share too (not an easy run). */
const HARD_PEAK_MIN_AVG_SHARE = 0.78;

interface WindowStats {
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
  /** Distinct local calendar days with at least one activity. */
  active_days: number;
}

type DistanceRank = 'longest' | '2nd longest' | 'shortest' | '2nd shortest';

interface SportComparison {
  sport_type: string;
  /** How many recent same-sport sessions the pace/HR baseline averages over. */
  sample_size: number;
  /** True when the baseline was limited to runs within ±25 % of this distance. */
  similar_distance_peers: boolean;
  speed_vs_recent_avg_pct: number | null;
  avg_hr_delta_bpm: number | null;
  /** Speed within ±3% of the recent same-sport average. */
  pace_is_typical: boolean | null;
  /** Only set at the extremes of the 28-day same-sport list. */
  distance_rank_28d?: DistanceRank;
  /** Cadence minus the 28-day same-sport average, full steps/min; only when |Δ| ≥ 4. */
  cadence_vs_recent_spm?: number;
}

/** One recent session, compact — lets the model reason about sequencing. */
interface RecentRun {
  days_ago: number;
  /** Only set for non-run sports. */
  sport?: string;
  distance_km: number;
  pace: string | null;
  avg_hr?: number;
  /** Only ever true — see `isHighIntensity`. */
  hard?: true;
}

/** The most recent run on (what looks like) the same route, and how this one compares. */
interface SameRouteMatch extends SameRouteDetail {
  /** How many earlier runs in the fetched history matched the route. */
  matches: number;
  last: { days_ago: number; pace: string | null; avg_hr?: number };
  /** This run's pace minus the last matching run's, s/km (negative = faster). */
  pace_delta_s_per_km: number | null;
  hr_delta_bpm: number | null;
  /** Only ever true: no earlier match in the history was this fast. */
  fastest_of_matches?: true;
  /** Days since a match was at least this fast; only when it is a milestone. */
  fastest_since_days?: number;
}

/**
 * Longer-horizon "firsts". Each field is only set when it is a milestone; a
 * value equal to `TrainingContext.history_days` means "at least that long" —
 * nothing in the fetched history beat it.
 */
interface Milestones {
  longest_run_since_days?: number;
  /** Fastest average pace among runs of 10 km or more. */
  fastest_10k_plus_since_days?: number;
  /** This calendar week (so far) already exceeds this many prior weeks' run km. */
  biggest_week_since_weeks?: number;
  /**
   * The run km of this same calendar month last year, set only on the run that
   * takes this month past it.
   */
  passed_last_year_month_km?: number;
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
  /** How far back the fetched history reaches (bounds the milestone claims). */
  history_days: number;
  /** The last ~10 days before this activity, newest first. */
  recent_runs: RecentRun[];
  /** Null when no earlier run in the history matched this route. */
  same_route: SameRouteMatch | null;
  /** Null when nothing about this run is a longer-horizon first. */
  milestones: Milestones | null;
}

/**
 * Build the training context for `current` given the athlete's `recent` list.
 * `historyDays` is how far back `recent` reaches; milestone claims are capped
 * by it.
 */
export function buildTrainingContext(
  current: StravaActivity,
  recent: StravaActivity[],
  now: Date,
  dob: Date | null = null,
  historyDays = 35,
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
    history_days: historyDays,
    recent_runs: buildRecentRuns(
      past.filter((a) => inRange(a, anchorWallMs - RECENT_RUNS_DAYS * DAY_MS)),
      anchorWallMs,
      hrMaxRef,
    ),
    same_route: buildSameRoute(current, past, anchorWallMs),
    milestones: computeMilestones(
      current,
      past.filter((a) => inRange(a, anchorWallMs - historyDays * DAY_MS)),
      anchorWallMs,
      weekStartMs,
      historyDays,
    ),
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
  const activeDays = new Set<string>();

  for (const a of activities) {
    const t = activityWallMs(a);
    if (t != null) activeDays.add(localDateString(t));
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
    active_days: activeDays.size,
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

/**
 * Compare the current activity to recent same-sport sessions. Pace and HR are
 * compared against runs of similar distance when enough exist (a 24 km long
 * run is not slower "than normal" because the normal is 12 km); distance is
 * expressed as a rank, and only at the extremes.
 */
function buildComparison(
  current: StravaActivity,
  baseline: StravaActivity[],
): SportComparison | null {
  const sport = sportOf(current);
  if (!sport) return null;

  const sameSport = baseline.filter((a) => sportOf(a) === sport);
  if (sameSport.length === 0) return null;

  const dist = current.distance ?? 0;
  const similar = sameSport.filter(
    (a) =>
      a.distance != null &&
      Math.abs(a.distance - dist) <= dist * PEER_DISTANCE_TOLERANCE,
  );
  const peers = similar.length >= MIN_SIMILAR_PEERS ? similar : sameSport;

  const avgSpeed = avg(peers.map((a) => a.average_speed));
  const avgHr = avg(peers.map((a) => a.average_heartrate));
  const avgCadence = avg(sameSport.map((a) => a.average_cadence));

  const speed_vs_recent_avg_pct =
    current.average_speed != null && avgSpeed != null && avgSpeed > 0
      ? round((current.average_speed / avgSpeed - 1) * 100, 1)
      : null;
  const avg_hr_delta_bpm =
    current.average_heartrate != null && avgHr != null
      ? Math.round(current.average_heartrate - avgHr)
      : null;
  const pace_is_typical =
    speed_vs_recent_avg_pct != null
      ? Math.abs(speed_vs_recent_avg_pct) <= 3
      : null;

  const out: SportComparison = {
    sport_type: sport,
    sample_size: peers.length,
    similar_distance_peers: peers === similar,
    speed_vs_recent_avg_pct,
    avg_hr_delta_bpm,
    pace_is_typical,
  };

  const rank = distanceRank(current, sameSport);
  if (rank) out.distance_rank_28d = rank;

  if (current.average_cadence != null && avgCadence != null) {
    // Strava reports run cadence per leg; double for full steps/min.
    const delta = Math.round((current.average_cadence - avgCadence) * 2);
    if (Math.abs(delta) >= MIN_CADENCE_DELTA_SPM)
      out.cadence_vs_recent_spm = delta;
  }
  return out;
}

/** Where `current` sits by distance among same-sport runs; extremes only. */
function distanceRank(
  current: StravaActivity,
  sameSport: StravaActivity[],
): DistanceRank | null {
  const n = sameSport.length + 1;
  if (n < MIN_RANKED_RUNS) return null;
  const dist = current.distance ?? 0;
  const longer = sameSport.filter((a) => (a.distance ?? 0) > dist).length;
  const shorter = sameSport.filter((a) => (a.distance ?? 0) < dist).length;
  if (longer === 0) return 'longest';
  if (longer === 1) return '2nd longest';
  if (shorter === 0) return 'shortest';
  if (shorter === 1) return '2nd shortest';
  return null;
}

/** The last ~10 days of sessions before this one, newest first. */
function buildRecentRuns(
  activities: StravaActivity[],
  anchorWallMs: number,
  hrMax: number | null,
): RecentRun[] {
  return [...activities]
    .sort((a, b) => (activityWallMs(b) ?? 0) - (activityWallMs(a) ?? 0))
    .map((a) => {
      const sport = sportOf(a);
      const run: RecentRun = {
        days_ago: daysAgo(a, anchorWallMs),
        distance_km: round((a.distance ?? 0) / 1000, 1),
        pace: paceMinPerKm(a.average_speed),
      };
      if (sport && !isRunSport(sport)) run.sport = sport;
      if (a.average_heartrate != null)
        run.avg_hr = Math.round(a.average_heartrate);
      if (isHighIntensity(a, hrMax)) run.hard = true;
      return run;
    });
}

/**
 * Earlier runs on what looks like the same route — same start point (within
 * 300 m), same distance (±5 %) and similar climbing — newest first.
 */
export function findSameRouteRuns(
  current: StravaActivity,
  history: StravaActivity[],
): StravaActivity[] {
  const sport = sportOf(current);
  const start = current.start_latlng;
  const dist = current.distance;
  const currentMs = activityWallMs(current);
  if (!sport || !start || !dist || currentMs == null) return [];
  const climb = current.total_elevation_gain ?? 0;
  const climbSlack = Math.max(
    climb * SAME_ROUTE_ELEVATION_TOLERANCE,
    SAME_ROUTE_ELEVATION_SLACK_M,
  );

  return history
    .filter(
      (a) =>
        a.id !== current.id &&
        (activityWallMs(a) ?? Infinity) < currentMs &&
        sportOf(a) === sport &&
        a.start_latlng != null &&
        a.distance != null &&
        metresBetween(start, a.start_latlng) <= SAME_ROUTE_START_M &&
        Math.abs(a.distance - dist) <= dist * SAME_ROUTE_DISTANCE_TOLERANCE &&
        Math.abs((a.total_elevation_gain ?? 0) - climb) <= climbSlack,
    )
    .sort((a, b) => (activityWallMs(b) ?? 0) - (activityWallMs(a) ?? 0));
}

/**
 * Compare this run to the most recent one on the same route. The honest
 * like-for-like comparison: same loop, different day.
 */
function buildSameRoute(
  current: StravaActivity,
  history: StravaActivity[],
  anchorWallMs: number,
): SameRouteMatch | null {
  const matches = findSameRouteRuns(current, history);
  const last = matches[0];
  if (!last) return null;

  const out: SameRouteMatch = {
    matches: matches.length,
    last: {
      days_ago: daysAgo(last, anchorWallMs),
      pace: paceMinPerKm(last.average_speed),
    },
    pace_delta_s_per_km:
      current.average_speed && last.average_speed
        ? Math.round(1000 / current.average_speed - 1000 / last.average_speed)
        : null,
    hr_delta_bpm:
      current.average_heartrate != null && last.average_heartrate != null
        ? Math.round(current.average_heartrate - last.average_heartrate)
        : null,
  };
  if (Math.abs(out.hr_delta_bpm ?? 0) > MAX_ROUTE_HR_DELTA_BPM)
    out.hr_delta_bpm = null;
  else if (last.average_heartrate != null)
    out.last.avg_hr = Math.round(last.average_heartrate);

  const speed = current.average_speed ?? 0;
  if (speed > 0 && matches.length >= MIN_ROUTE_RANK_MATCHES) {
    // Newest first, so the index is how many runs in a row this one beat. A
    // long gap since the route was last run is not a milestone by itself.
    const beaten = matches.findIndex((a) => (a.average_speed ?? 0) >= speed);
    const asFast = matches[beaten];
    if (!asFast) {
      out.fastest_of_matches = true;
    } else if (beaten >= MIN_ROUTE_RANK_MATCHES) {
      const since = daysAgo(asFast, anchorWallMs);
      if (since >= MIN_MILESTONE_DAYS) out.fastest_since_days = since;
    }
  }
  return out;
}

/**
 * Longer-horizon firsts over the whole fetched history (runs only). A field
 * is set when the last run that beat this one is at least MIN_MILESTONE_DAYS
 * back, or none did (then the value is the history length: "at least").
 */
function computeMilestones(
  current: StravaActivity,
  history: StravaActivity[],
  anchorWallMs: number,
  weekStartMs: number,
  historyDays: number,
): Milestones | null {
  const sport = sportOf(current);
  if (!sport || !isRunSport(sport)) return null;
  const runs = history.filter((a) => isRunSport(sportOf(a)));
  // No history (e.g. the list fetch failed) is not evidence of a first.
  if (runs.length === 0) return null;
  const out: Milestones = {};

  const dist = current.distance ?? 0;
  if (dist >= MILESTONE_MIN_DISTANCE_M) {
    const since = daysSinceLast(
      runs.filter((a) => (a.distance ?? 0) >= dist),
      anchorWallMs,
      historyDays,
    );
    if (since >= MIN_MILESTONE_DAYS) out.longest_run_since_days = since;
  }

  const speed = current.average_speed ?? 0;
  if (dist >= MILESTONE_MIN_DISTANCE_M && speed > 0) {
    const since = daysSinceLast(
      runs.filter(
        (a) =>
          (a.distance ?? 0) >= MILESTONE_MIN_DISTANCE_M &&
          (a.average_speed ?? 0) >= speed,
      ),
      anchorWallMs,
      historyDays,
    );
    if (since >= MIN_MILESTONE_DAYS) out.fastest_10k_plus_since_days = since;
  }

  // Run km this calendar week (incl. this run) vs each prior full week.
  const historyStartMs = anchorWallMs - historyDays * DAY_MS;
  const kmBetween = (startMs: number, endMs: number): number =>
    runs
      .filter((a) => {
        const t = activityWallMs(a);
        return t != null && t >= startMs && t < endMs;
      })
      .reduce((km, a) => km + (a.distance ?? 0) / 1000, 0);
  const thisWeek = kmBetween(weekStartMs, anchorWallMs + 1) + dist / 1000;
  let smallerWeeks = 0;
  for (let k = 1; k <= MAX_MILESTONE_WEEKS; k++) {
    const start = weekStartMs - k * 7 * DAY_MS;
    if (start < historyStartMs) break;
    if (kmBetween(start, start + 7 * DAY_MS) >= thisWeek) break;
    smallerWeeks++;
  }
  if (smallerWeeks >= MIN_MILESTONE_WEEKS)
    out.biggest_week_since_weeks = smallerWeeks;

  // This month vs the whole same month last year, reported once: on the run
  // that crosses it.
  const month = new Date(startOfMonthWallMs(anchorWallMs));
  const y = month.getUTCFullYear() - 1;
  const m = month.getUTCMonth();
  if (Date.UTC(y, m, 1) >= historyStartMs) {
    const lastYear = kmBetween(Date.UTC(y, m, 1), Date.UTC(y, m + 1, 1));
    const before = kmBetween(month.getTime(), anchorWallMs + 1);
    if (
      lastYear >= MIN_LAST_YEAR_MONTH_KM &&
      before <= lastYear &&
      before + dist / 1000 > lastYear
    )
      out.passed_last_year_month_km = Math.round(lastYear);
  }

  return Object.keys(out).length > 0 ? out : null;
}

/** Days since the most recent of `activities`, or `fallback` when empty. */
function daysSinceLast(
  activities: StravaActivity[],
  anchorWallMs: number,
  fallback: number,
): number {
  let latest: number | null = null;
  for (const a of activities) {
    const t = activityWallMs(a);
    if (t != null && (latest == null || t > latest)) latest = t;
  }
  return latest == null
    ? fallback
    : Math.floor((anchorWallMs - latest) / DAY_MS);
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

function sportOf(a: StravaActivity): string | undefined {
  return a.sport_type ?? a.type;
}

/** Whole calendar days (wall frame) from `a` back to the anchor. */
function daysAgo(a: StravaActivity, anchorWallMs: number): number {
  const t = activityWallMs(a) ?? anchorWallMs;
  return Math.round(
    (startOfDayWallMs(anchorWallMs) - startOfDayWallMs(t)) / DAY_MS,
  );
}

/** Equirectangular distance in metres — plenty for a 300 m match radius. */
function metresBetween(a: [number, number], b: [number, number]): number {
  const toRad = Math.PI / 180;
  const dLat = (b[0] - a[0]) * toRad;
  const dLon = (b[1] - a[1]) * toRad * Math.cos(((a[0] + b[0]) / 2) * toRad);
  return Math.sqrt(dLat * dLat + dLon * dLon) * 6_371_000;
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
