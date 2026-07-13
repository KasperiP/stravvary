import assert from "node:assert/strict"
import { describe, it } from "node:test"

import type { StravaActivity, StravaStreamSet } from "../lib/strava.js"
import { analyzeStreams } from "../lib/streams.js"

interface SyntheticOpts {
    durationS: number
    dtS?: number
    v: (t: number) => number
    hr?: (t: number) => number
    gradePct?: (t: number) => number
}

/** Build a synthetic stream set from time-functions for pace/HR/grade. */
function synth({ durationS, dtS = 1, v, hr, gradePct }: SyntheticOpts): StravaStreamSet {
    const time: number[] = []
    const velocity: number[] = []
    const heartrate: number[] = []
    const grade: number[] = []
    for (let t = 0; t <= durationS; t += dtS) {
        time.push(t)
        velocity.push(v(t))
        if (hr) heartrate.push(hr(t))
        if (gradePct) grade.push(gradePct(t))
    }
    const streams: StravaStreamSet = { time, velocity_smooth: velocity }
    if (hr) streams.heartrate = heartrate
    if (gradePct) streams.grade_smooth = grade
    return streams
}

const run: StravaActivity = { id: 1, name: "t", sport_type: "Run" }

describe("analyzeStreams", () => {
    it("reports ~zero decoupling for a steady run", () => {
        const m = analyzeStreams(
            synth({ durationS: 1800, v: () => 3, hr: () => 150 }),
            run,
        )
        assert.ok(m)
        assert.ok(m.decoupling_pct != null)
        assert.ok(Math.abs(m.decoupling_pct) < 0.5)
        assert.equal(m.fastest_1min_pace, "5:33") // 3 m/s throughout
        assert.equal(m.surge_count, null) // zero surges → omitted
        assert.equal(m.terminal_fade_pct, null)
    })

    it("detects decoupling when HR rises at even pace", () => {
        const m = analyzeStreams(
            synth({
                durationS: 1800,
                v: () => 3,
                hr: (t) => (t < 900 ? 150 : 162),
            }),
            run,
        )
        assert.ok(m)
        assert.ok(m.decoupling_pct != null)
        // EF drop ≈ 1 − 150/162 ≈ 7.4%, minus a little smear from the HR lag.
        assert.ok(m.decoupling_pct > 6 && m.decoupling_pct < 9)
    })

    it("gives ~the same decoupling on downsampled streams", () => {
        const opts: SyntheticOpts = {
            durationS: 1800,
            v: () => 3,
            hr: (t) => (t < 900 ? 150 : 162),
        }
        const at1s = analyzeStreams(synth({ ...opts, dtS: 1 }), run)
        const at5s = analyzeStreams(synth({ ...opts, dtS: 5 }), run)
        assert.ok(at1s?.decoupling_pct != null && at5s?.decoupling_pct != null)
        assert.ok(Math.abs(at1s.decoupling_pct - at5s.decoupling_pct) < 1)
    })

    it("withholds decoupling for interval-shaped runs, but counts surges", () => {
        const m = analyzeStreams(
            synth({
                durationS: 1800,
                // 60 s hard / 60 s easy — velocity CV ≈ 0.43
                v: (t) => (Math.floor(t / 60) % 2 === 0 ? 5 : 2),
                hr: () => 150,
            }),
            run,
        )
        assert.ok(m)
        assert.equal(m.decoupling_pct, null)
        assert.ok((m.surge_count ?? 0) >= 10)
    })

    it("computes GAP faster than raw pace on a steady climb", () => {
        const m = analyzeStreams(
            synth({ durationS: 1800, v: () => 3, gradePct: () => 5 }),
            run,
        )
        assert.ok(m)
        assert.ok(m.gap_vs_pace_pct != null && m.gap_vs_pace_pct > 20)
        assert.ok(m.gap_min_per_km != null)
    })

    it("omits GAP on flat runs, for VirtualRun, and without grade data", () => {
        const flat = analyzeStreams(
            synth({ durationS: 1800, v: () => 3, gradePct: () => 0 }),
            run,
        )
        assert.equal(flat?.gap_min_per_km, null)

        const virtual = analyzeStreams(
            synth({ durationS: 1800, v: () => 3, gradePct: () => 5 }),
            { ...run, sport_type: "VirtualRun" },
        )
        assert.equal(virtual?.gap_min_per_km, null)

        const gradeless = analyzeStreams(
            synth({ durationS: 1800, v: () => 3 }),
            run,
        )
        assert.equal(gradeless?.gap_min_per_km, null)
    })

    it("reports a terminal fade only when the last 10% is clearly slower", () => {
        const faded = analyzeStreams(
            synth({ durationS: 1800, v: (t) => (t < 1620 ? 3 : 2.4) }),
            run,
        )
        assert.ok(faded?.terminal_fade_pct != null)
        assert.ok(faded.terminal_fade_pct >= 15)
    })

    it("caps pause gaps so they cannot dominate time-weighted stats", () => {
        // 15 min at 3 m/s with a 10-minute recording gap in the middle. The gap
        // sample must count for ≤15 s, so the fade/surge/pace numbers stay sane.
        const time: number[] = []
        const velocity: number[] = []
        for (let t = 0; t <= 450; t++) {
            time.push(t)
            velocity.push(3)
        }
        for (let t = 1050; t <= 1500; t++) {
            time.push(t)
            velocity.push(3)
        }
        const m = analyzeStreams({ time, velocity_smooth: velocity }, run)
        assert.ok(m)
        assert.equal(m.fastest_1min_pace, "5:33")
        assert.equal(m.terminal_fade_pct, null)
        assert.equal(m.surge_count, null)
    })

    it("returns null for unusable streams", () => {
        assert.equal(analyzeStreams({}, run), null)
        assert.equal(
            analyzeStreams(
                synth({ durationS: 120, v: () => 3 }), // 2 min — too short
                run,
            ),
            null,
        )
    })
})
