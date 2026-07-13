// Derived training metrics, precomputed in code so the model never does
// arithmetic: pacing shape from per-km splits, an HR-drift proxy, the
// acute:chronic load ratio and an aerobic efficiency-factor trend. The model
// receives these as conclusions and only has to narrate them.
//
// Pure functions, no I/O. Everything returns null when the underlying data is
// too sparse to say anything defensible — a null block simply never reaches
// the prompt (dropNulls upstream), which beats a shaky number.

import { isRunSport, type StravaActivity, type StravaSplit } from "./strava.js"

/** Below this, a split is a trailing partial too short to trust for pacing. */
const MIN_SPLIT_DISTANCE_M = 400
/** Fewer usable splits than this and halves are too noisy to classify. */
const MIN_SPLITS = 4
/** Even pacing: second-half pace within ±1% of the first half. */
const EVEN_SPLIT_PCT = 1
/** A last quarter at least this much slower than the rest reads as a fade. */
const FADE_PCT = 8
/** HR-based metrics need HR on at least this share of the samples/splits. */
const MIN_HR_COVERAGE = 0.8

/** Conclusions about how the run's pace and HR developed, from per-km splits. */
export interface PacingAnalysis {
    /** negative = sped up, positive = slowed down, even = within ±1%. */
    split_type: "negative" | "even" | "positive"
    /** Second-half pace vs first half, % — positive means it slowed. */
    second_half_vs_first_pct: number
    /** Last-quarter pace vs the rest, % — positive means it slowed. */
    last_quarter_vs_rest_pct: number | null
    /** True when the last quarter was markedly (≥8%) slower than the rest. */
    fade: boolean
    /**
     * Splits-based aerobic-decoupling proxy: how much HR rose relative to pace
     * from the first half to the second (Pa:HR, % — positive = drift). The
     * per-half EF ratio self-normalizes for pace changes.
     */
    hr_drift_pct: number | null
}

/** Analyze pacing shape from per-km splits; null when splits are too few. */
export function analyzePacing(splits?: StravaSplit[]): PacingAnalysis | null {
    if (!splits) return null
    const usable = splits.filter(
        (s) =>
            (s.average_speed ?? 0) > 0 &&
            (s.moving_time ?? 0) > 0 &&
            (s.distance ?? 0) >= MIN_SPLIT_DISTANCE_M,
    )
    if (usable.length < MIN_SPLITS) return null

    const total = sum(usable.map((s) => s.distance ?? 0))

    // Assign each split to a portion of the run by the midpoint of where it
    // falls in cumulative distance, so halves/quarters stay distance-true even
    // when split lengths vary.
    let cumulative = 0
    const first: StravaSplit[] = []
    const second: StravaSplit[] = []
    const lastQuarter: StravaSplit[] = []
    const rest: StravaSplit[] = []
    for (const s of usable) {
        const midpoint = cumulative + (s.distance ?? 0) / 2
        cumulative += s.distance ?? 0
        ;(midpoint <= total / 2 ? first : second).push(s)
        ;(midpoint > total * 0.75 ? lastQuarter : rest).push(s)
    }
    const paceFirst = pacePerMetre(first)
    const paceSecond = pacePerMetre(second)
    if (paceFirst == null || paceSecond == null) return null

    const secondVsFirst = round((paceSecond / paceFirst - 1) * 100, 1)
    const split_type =
        secondVsFirst <= -EVEN_SPLIT_PCT
            ? "negative"
            : secondVsFirst >= EVEN_SPLIT_PCT
              ? "positive"
              : "even"

    const paceLast = pacePerMetre(lastQuarter)
    const paceRest = pacePerMetre(rest)
    const lastQuarterVsRest =
        paceLast != null && paceRest != null
            ? round((paceLast / paceRest - 1) * 100, 1)
            : null

    return {
        split_type,
        second_half_vs_first_pct: secondVsFirst,
        last_quarter_vs_rest_pct: lastQuarterVsRest,
        fade: lastQuarterVsRest != null && lastQuarterVsRest >= FADE_PCT,
        hr_drift_pct: hrDrift(first, second, usable),
    }
}

/** Time-weighted pace in s/m for a group of splits, or null when empty. */
function pacePerMetre(splits: StravaSplit[]): number | null {
    const time = sum(splits.map((s) => s.moving_time ?? 0))
    const dist = sum(splits.map((s) => s.distance ?? 0))
    return time > 0 && dist > 0 ? time / dist : null
}

/**
 * Pa:HR decoupling proxy from split averages: per-half EF = speed / HR, drift
 * = how much EF fell from the first half to the second (positive %). Needs HR
 * on ≥80% of the usable splits.
 */
function hrDrift(
    first: StravaSplit[],
    second: StravaSplit[],
    usable: StravaSplit[],
): number | null {
    const withHr = usable.filter((s) => s.average_heartrate != null)
    if (withHr.length < usable.length * MIN_HR_COVERAGE) return null
    const ef1 = halfEf(first)
    const ef2 = halfEf(second)
    if (ef1 == null || ef2 == null || ef1 <= 0) return null
    return round(((ef1 - ef2) / ef1) * 100, 1)
}

/** EF (speed per heartbeat) for one half, time-weighted across its splits. */
function halfEf(splits: StravaSplit[]): number | null {
    const withHr = splits.filter(
        (s) => s.average_heartrate != null && (s.average_heartrate ?? 0) > 0,
    )
    const time = sum(withHr.map((s) => s.moving_time ?? 0))
    const dist = sum(withHr.map((s) => s.distance ?? 0))
    const hrTime = sum(
        withHr.map((s) => (s.average_heartrate ?? 0) * (s.moving_time ?? 0)),
    )
    if (time <= 0 || dist <= 0 || hrTime <= 0) return null
    return dist / time / (hrTime / time) // speed ÷ time-weighted avg HR
}

// ---------------------------------------------------------------------------

/**
 * Acute:chronic workload ratio — the last 7 days' load against the average
 * week of the last 28 days. The classic ramp-rate signal: ~0.8–1.3 is a
 * sustainable band, above it load is rising fast.
 */
export interface LoadRatio {
    acute_7d_load: number
    /** 28-day load expressed per week (sum ÷ 4) so the ratio compares weeks. */
    chronic_28d_weekly_load: number
    acwr: number
    /** What "load" is measured in — Strava relative effort, or minutes moved. */
    basis: "relative_effort" | "duration"
    classification: "low" | "optimal" | "elevated" | "high"
}

/**
 * Compute the acute:chronic load ratio. Both windows must INCLUDE the current
 * activity (it is part of this week's load). Null when the 28-day history is
 * too sparse for a meaningful baseline.
 */
export function computeLoadRatio(
    last7: StravaActivity[],
    last28: StravaActivity[],
): LoadRatio | null {
    if (last28.length < 4) return null

    // Use relative effort only when it covers (nearly) the whole window;
    // otherwise fall back to duration for every activity — never mix units.
    const withEffort = last28.filter((a) => a.suffer_score != null).length
    const basis: LoadRatio["basis"] =
        withEffort >= last28.length * 0.8 ? "relative_effort" : "duration"
    const load = (a: StravaActivity): number =>
        basis === "relative_effort"
            ? (a.suffer_score ?? 0)
            : (a.moving_time ?? 0) / 60

    const acute = sum(last7.map(load))
    const chronicWeekly = sum(last28.map(load)) / 4
    if (chronicWeekly <= 0) return null

    const acwr = round(acute / chronicWeekly, 2)
    return {
        acute_7d_load: Math.round(acute),
        chronic_28d_weekly_load: Math.round(chronicWeekly),
        acwr,
        basis,
        classification:
            acwr < 0.8
                ? "low"
                : acwr <= 1.3
                  ? "optimal"
                  : acwr <= 1.5
                    ? "elevated"
                    : "high",
    }
}

// ---------------------------------------------------------------------------

/**
 * This run's aerobic efficiency factor (EF = speed ÷ HR) against the athlete's
 * recent easy-run baseline. A rising EF — same pace at lower HR — is one of
 * the few honest fitness signals extractable from summary data.
 */
export interface EfficiencyTrend {
    /** EF as metres per heartbeat ((m/s × 60) ÷ bpm) — comparable, unitless-ish. */
    current_ef: number
    baseline_ef: number
    /** Positive = better economy than the recent easy-run baseline. */
    ef_vs_baseline_pct: number
    /** How many recent aerobic runs the baseline averages over. */
    baseline_runs: number
}

/** Upper HR bound (share of max) for a run to count as aerobic/easy. */
const AEROBIC_HR_SHARE = 0.82
const MIN_EF_DISTANCE_M = 3000
const MIN_EF_MOVING_S = 20 * 60
const MIN_EF_BASELINE_RUNS = 3

/**
 * Compare the current run's EF to the recent aerobic baseline. EF is only
 * comparable between easy efforts, so both the current run and every baseline
 * run must pass the aerobic filter; null whenever that isn't the case.
 */
export function computeEfficiencyTrend(
    current: StravaActivity,
    rolling28: StravaActivity[],
    hrMaxRef: number | null,
): EfficiencyTrend | null {
    if (hrMaxRef == null || hrMaxRef <= 0) return null
    if (!isAerobicRun(current, hrMaxRef)) return null

    const baseline = rolling28.filter((a) => isAerobicRun(a, hrMaxRef))
    if (baseline.length < MIN_EF_BASELINE_RUNS) return null

    const currentEf = ef(current)
    const baselineEf =
        sum(baseline.map(ef)) / baseline.length
    if (currentEf <= 0 || baselineEf <= 0) return null

    return {
        current_ef: round(currentEf, 2),
        baseline_ef: round(baselineEf, 2),
        ef_vs_baseline_pct: round((currentEf / baselineEf - 1) * 100, 1),
        baseline_runs: baseline.length,
    }
}

/** A steady easy run with HR data — the only kind EF comparisons are valid on. */
function isAerobicRun(a: StravaActivity, hrMaxRef: number): boolean {
    return (
        isRunSport(a.sport_type ?? a.type) &&
        (a.average_speed ?? 0) > 0 &&
        (a.average_heartrate ?? 0) > 0 &&
        (a.average_heartrate ?? 0) <= AEROBIC_HR_SHARE * hrMaxRef &&
        (a.distance ?? 0) >= MIN_EF_DISTANCE_M &&
        (a.moving_time ?? 0) >= MIN_EF_MOVING_S
    )
}

/** EF in metres per heartbeat: (speed m/s × 60) ÷ avg HR. Callers pre-filter. */
function ef(a: StravaActivity): number {
    return ((a.average_speed ?? 0) * 60) / (a.average_heartrate ?? 1)
}

// --- small helpers ---------------------------------------------------------

function sum(values: number[]): number {
    let total = 0
    for (const v of values) total += v
    return total
}

function round(n: number, decimals: number): number {
    const factor = 10 ** decimals
    return Math.round(n * factor) / factor
}
