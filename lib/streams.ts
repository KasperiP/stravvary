// Reduce raw activity streams (second-by-second-ish time series) to a handful
// of coach-ready numbers: aerobic decoupling (Pa:HR), grade-adjusted pace and
// surge/fade facts. The time series never reaches the model — only these
// conclusions do.
//
// Streams may be downsampled by Strava, so nothing here assumes a fixed sample
// rate: every aggregate integrates over the time stream (dt-weighted), and
// pause gaps are tamed by capping a single sample's dt.
//
// Pure functions, no I/O.

import type { StravaActivity, StravaStreamSet } from "./strava.js"

/** Longest interval one sample may represent — beyond this it's a pause gap. */
const MAX_SAMPLE_DT_S = 15
/** Below this speed a sample counts as stopped (when no moving stream exists). */
const MIN_MOVING_SPEED_MS = 0.5
/** Everything below this much moving time is too short to say anything about. */
const MIN_ANALYZABLE_MOVING_S = 5 * 60
/** Decoupling needs a sustained effort to mean anything. */
const MIN_DECOUPLING_MOVING_S = 15 * 60
/** HR must cover at least this share of moving time for HR-based metrics. */
const MIN_HR_COVERAGE = 0.8
/** HR responds to pace with a lag; shift HR back this much when pairing. */
const HR_LAG_S = 30
/** Velocity CV above this means intervals — decoupling is meaningless there. */
const MAX_STEADY_CV = 0.3
/** Minetti's cost polynomial is only valid on moderate grades; clamp spikes. */
const MAX_GRADE = 0.35
/** Report GAP only when it differs from raw pace by at least this much (%). */
const MIN_GAP_DELTA_PCT = 2
/** A surge: sustained at least this long, this far above the run's avg speed. */
const SURGE_MIN_S = 30
const SURGE_SPEED_FACTOR = 1.12
/** Report a terminal fade only past this size (%). */
const MIN_TERMINAL_FADE_PCT = 5

/** Stream-derived conclusions for the prompt. Null fields are simply omitted. */
export interface StreamMetrics {
    /** Pa:HR aerobic decoupling, % — supersedes the splits-based hr_drift_pct. */
    decoupling_pct: number | null
    /** Grade-adjusted pace ("M:SS" per km, Minetti cost model). */
    gap_min_per_km: string | null
    /** How much faster GAP is than raw pace, % — positive on hilly runs. */
    gap_vs_pace_pct: number | null
    /** The run's fastest rolling 60 s as a pace, and when it happened. */
    fastest_1min_pace: string | null
    fastest_1min_at_min: number | null
    /** Distinct ≥30 s episodes ≥12% above the run's average moving speed. */
    surge_count: number | null
    /** Last 10% of moving time vs the rest, % slower; only when ≥5. */
    terminal_fade_pct: number | null
}

/** One resampled observation covering `dt` seconds ending at `t`. */
interface Sample {
    t: number // seconds since activity start (interval end)
    dt: number // seconds this sample covers (capped)
    v: number // m/s
    hr: number | null // HR paired with a +30 s lag, for Pa:HR
    grade: number | null // gradient as a fraction, clamped
    moving: boolean
}

/**
 * Reduce raw streams to StreamMetrics, or null when the streams are unusable
 * (no velocity source, or under ~5 minutes of moving time).
 */
export function analyzeStreams(
    streams: StravaStreamSet,
    activity: StravaActivity,
): StreamMetrics | null {
    const samples = buildSamples(streams)
    if (samples == null) return null

    const moving = samples.filter((s) => s.moving)
    const movingTime = sum(moving.map((s) => s.dt))
    if (movingTime < MIN_ANALYZABLE_MOVING_S) return null

    const avgSpeed = sum(moving.map((s) => s.v * s.dt)) / movingTime
    if (avgSpeed <= 0) return null

    const sport = activity.sport_type ?? activity.type
    const gap = computeGap(moving, movingTime, avgSpeed, sport)
    const oneMin = fastestWindow(moving, 60)

    return {
        decoupling_pct: computeDecoupling(moving, movingTime, avgSpeed),
        gap_min_per_km: gap?.pace ?? null,
        gap_vs_pace_pct: gap?.vsPacePct ?? null,
        fastest_1min_pace: oneMin ? paceClock(oneMin.speed) : null,
        fastest_1min_at_min: oneMin ? Math.round(oneMin.startT / 60) : null,
        surge_count: countSurges(moving, avgSpeed),
        terminal_fade_pct: terminalFade(moving, movingTime),
    }
}

/**
 * Resample the raw streams into dt-weighted observations. Velocity comes from
 * velocity_smooth, else from distance deltas (footpod/treadmill case); null
 * when neither exists. HR is paired with a +30 s lag so effort and the heart's
 * response line up. A sample's dt is capped so recording gaps (pauses) don't
 * dominate any time-weighted aggregate.
 */
function buildSamples(streams: StravaStreamSet): Sample[] | null {
    const time = streams.time
    if (!time || time.length < 2) return null
    if (!streams.velocity_smooth && !streams.distance) return null

    const samples: Sample[] = []
    let hrCursor = 0
    for (let i = 1; i < time.length; i++) {
        const t = time[i] ?? 0
        const rawDt = t - (time[i - 1] ?? 0)
        if (rawDt <= 0) continue
        const dt = Math.min(rawDt, MAX_SAMPLE_DT_S)

        let v = streams.velocity_smooth?.[i]
        if (v == null) {
            const d = streams.distance?.[i]
            const dPrev = streams.distance?.[i - 1]
            // Derive over the RAW gap so a pause reads as slow, not as a burst.
            v = d != null && dPrev != null ? (d - dPrev) / rawDt : undefined
        }
        if (v == null || !Number.isFinite(v) || v < 0) continue

        // HR at t + lag, found by walking a monotonic cursor over the time stream.
        let hr: number | null = null
        if (streams.heartrate) {
            while (
                hrCursor < time.length - 1 &&
                (time[hrCursor] ?? 0) < t + HR_LAG_S
            ) {
                hrCursor++
            }
            const lagged = time[hrCursor] ?? 0
            hr =
                lagged >= t + HR_LAG_S
                    ? (streams.heartrate[hrCursor] ?? null)
                    : null // ran off the end — the last ~30 s have no pair
        }

        let grade: number | null = null
        const g = streams.grade_smooth?.[i]
        if (g != null) {
            grade = g / 100
        } else {
            const alt = streams.altitude?.[i]
            const altPrev = streams.altitude?.[i - 1]
            const d = streams.distance?.[i]
            const dPrev = streams.distance?.[i - 1]
            if (alt != null && altPrev != null && d != null && dPrev != null) {
                const dd = d - dPrev
                grade = dd > 1 ? (alt - altPrev) / dd : 0
            }
        }
        if (grade != null) grade = clamp(grade, -MAX_GRADE, MAX_GRADE)

        const movingFlag = streams.moving?.[i]
        samples.push({
            t,
            dt,
            v,
            hr,
            grade,
            moving: movingFlag ?? v >= MIN_MOVING_SPEED_MS,
        })
    }
    return samples.length > 0 ? samples : null
}

/**
 * Pa:HR aerobic decoupling: EF (speed ÷ HR) of the first half of moving time
 * vs the second, as the % EF fell. Only defined for sustained, steady efforts:
 * needs ≥15 min moving, ≥80% HR coverage, and a velocity CV low enough that
 * this wasn't an interval session (work/rest cycling breaks the metric).
 */
function computeDecoupling(
    moving: Sample[],
    movingTime: number,
    avgSpeed: number,
): number | null {
    if (movingTime < MIN_DECOUPLING_MOVING_S) return null

    const withHr = moving.filter((s) => s.hr != null && s.hr > 0)
    if (sum(withHr.map((s) => s.dt)) < movingTime * MIN_HR_COVERAGE) return null

    // Steady-state guard: dt-weighted coefficient of variation of speed.
    const variance =
        sum(moving.map((s) => (s.v - avgSpeed) ** 2 * s.dt)) / movingTime
    if (Math.sqrt(variance) / avgSpeed > MAX_STEADY_CV) return null

    // Halves by cumulative moving time.
    const half = movingTime / 2
    let cumulative = 0
    const first: Sample[] = []
    const second: Sample[] = []
    for (const s of moving) {
        cumulative += s.dt
        ;(cumulative <= half ? first : second).push(s)
    }
    const ef1 = halfEf(first)
    const ef2 = halfEf(second)
    if (ef1 == null || ef2 == null || ef1 <= 0) return null
    return round(((ef1 - ef2) / ef1) * 100, 1)
}

/** EF of one half: Σ(v·dt) ÷ Σ(hr·dt) over its HR-bearing samples. */
function halfEf(samples: Sample[]): number | null {
    const withHr = samples.filter((s) => s.hr != null && s.hr > 0)
    const speedSum = sum(withHr.map((s) => s.v * s.dt))
    const hrSum = sum(withHr.map((s) => (s.hr ?? 0) * s.dt))
    return hrSum > 0 ? speedSum / hrSum : null
}

/**
 * Grade-adjusted pace using Minetti et al. (2002)'s energy-cost-of-gradient
 * polynomial: each sample's distance is converted to the flat distance that
 * would cost the same energy, and GAP is the pace over that equivalent
 * distance. Skipped for VirtualRun (grade data is synthetic/absent) and when
 * no grade source exists; reported only when it differs enough from raw pace
 * to matter.
 */
function computeGap(
    moving: Sample[],
    movingTime: number,
    avgSpeed: number,
    sport?: string,
): { pace: string; vsPacePct: number } | null {
    if (sport === "VirtualRun") return null
    const graded = moving.filter((s) => s.grade != null)
    // Require grade on nearly all moving samples — a partial altitude record
    // would silently understate the adjustment.
    if (sum(graded.map((s) => s.dt)) < movingTime * 0.9) return null

    const flatCost = minettiCost(0)
    const equivalentDist = sum(
        graded.map((s) => s.v * s.dt * (minettiCost(s.grade ?? 0) / flatCost)),
    )
    const gradedTime = sum(graded.map((s) => s.dt))
    if (equivalentDist <= 0 || gradedTime <= 0) return null

    const gapSpeed = equivalentDist / gradedTime
    const vsPacePct = round((gapSpeed / avgSpeed - 1) * 100, 1)
    if (Math.abs(vsPacePct) < MIN_GAP_DELTA_PCT) return null

    const pace = paceClock(gapSpeed)
    return pace != null ? { pace, vsPacePct } : null
}

/** Metabolic cost of running (J/kg/m) at gradient `i`, Minetti et al. 2002. */
function minettiCost(i: number): number {
    return (
        155.4 * i ** 5 -
        30.4 * i ** 4 -
        43.3 * i ** 3 +
        46.3 * i ** 2 +
        19.5 * i +
        3.6
    )
}

/**
 * Fastest rolling window of ~`windowS` seconds of moving time, via a two-
 * pointer sweep. Returns its dt-weighted speed and start time, or null when
 * the run never fills one window.
 */
function fastestWindow(
    moving: Sample[],
    windowS: number,
): { speed: number; startT: number } | null {
    let best: { speed: number; startT: number } | null = null
    let a = 0
    let timeInWindow = 0
    let distInWindow = 0
    for (let b = 0; b < moving.length; b++) {
        const sb = moving[b]
        if (!sb) continue
        timeInWindow += sb.dt
        distInWindow += sb.v * sb.dt
        // Shrink from the left, but never below one full window.
        while (a < b) {
            const sa = moving[a]
            if (!sa || timeInWindow - sa.dt < windowS) break
            timeInWindow -= sa.dt
            distInWindow -= sa.v * sa.dt
            a++
        }
        if (timeInWindow >= windowS) {
            const speed = distInWindow / timeInWindow
            if (best == null || speed > best.speed) {
                const start = moving[a]
                best = { speed, startT: (start?.t ?? 0) - (start?.dt ?? 0) }
            }
        }
    }
    return best
}

/**
 * Count distinct surges: contiguous stretches ≥30 s of moving time at ≥12%
 * above the run's average moving speed. Zero is unremarkable and reported as
 * null so it never reaches the prompt.
 */
function countSurges(moving: Sample[], avgSpeed: number): number | null {
    const threshold = avgSpeed * SURGE_SPEED_FACTOR
    let count = 0
    let streak = 0
    for (const s of moving) {
        if (s.v >= threshold) {
            streak += s.dt
        } else {
            if (streak >= SURGE_MIN_S) count++
            streak = 0
        }
    }
    if (streak >= SURGE_MIN_S) count++
    return count > 0 ? count : null
}

/**
 * How much slower the last 10% of moving time was than everything before it
 * (%). Only reported when the slowdown is big enough to be a real fade — a
 * cooldown also shows up here, which the prompt warns the model about.
 */
function terminalFade(moving: Sample[], movingTime: number): number | null {
    const cutoff = movingTime * 0.9
    let cumulative = 0
    let restDist = 0
    let restTime = 0
    let lastDist = 0
    let lastTime = 0
    for (const s of moving) {
        cumulative += s.dt
        if (cumulative <= cutoff) {
            restDist += s.v * s.dt
            restTime += s.dt
        } else {
            lastDist += s.v * s.dt
            lastTime += s.dt
        }
    }
    if (restTime <= 0 || lastTime <= 0 || restDist <= 0) return null
    const restSpeed = restDist / restTime
    const lastSpeed = lastDist / lastTime
    const fadePct = round((1 - lastSpeed / restSpeed) * 100, 1)
    return fadePct >= MIN_TERMINAL_FADE_PCT ? fadePct : null
}

// --- small helpers ---------------------------------------------------------

/** Format m/s as a "M:SS" pace per kilometre (duplicated from openai.ts scale). */
function paceClock(speed: number): string | null {
    if (!speed || speed <= 0) return null
    const secPerKm = 1000 / speed
    let min = Math.floor(secPerKm / 60)
    let sec = Math.round(secPerKm % 60)
    if (sec === 60) {
        min += 1
        sec = 0
    }
    return `${min}:${String(sec).padStart(2, "0")}`
}

function clamp(n: number, lo: number, hi: number): number {
    return Math.min(hi, Math.max(lo, n))
}

function sum(values: number[]): number {
    let total = 0
    for (const v of values) total += v
    return total
}

function round(n: number, decimals: number): number {
    const factor = 10 ** decimals
    return Math.round(n * factor) / factor
}
