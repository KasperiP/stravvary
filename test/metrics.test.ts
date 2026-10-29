import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  analyzePacing,
  computeEfficiencyTrend,
  computeLoadRatio,
} from '../lib/metrics.js';
import type { StravaActivity, StravaSplit } from '../lib/strava.js';

/** A 1 km split at `paceSec` s/km, optionally with an average HR. */
function split(index: number, paceSec: number, hr?: number): StravaSplit {
  return {
    split: index,
    distance: 1000,
    moving_time: paceSec,
    average_speed: 1000 / paceSec,
    ...(hr != null && { average_heartrate: hr }),
  };
}

/** N equal splits followed by M equal splits, HR per phase optional. */
function twoPhase(
  n: number,
  pace1: number,
  m: number,
  pace2: number,
  hr1?: number,
  hr2?: number,
): StravaSplit[] {
  const out: StravaSplit[] = [];
  for (let i = 0; i < n; i++) out.push(split(i + 1, pace1, hr1));
  for (let i = 0; i < m; i++) out.push(split(n + i + 1, pace2, hr2));
  return out;
}

describe('analyzePacing', () => {
  it('classifies an even run', () => {
    const p = analyzePacing(twoPhase(4, 300, 4, 300));
    assert.ok(p);
    assert.equal(p.split_type, 'even');
    assert.equal(p.second_half_delta_s_per_km, null);
    assert.equal(p.fade, false);
  });

  it('classifies a negative split and reports the delta in s/km', () => {
    const p = analyzePacing(twoPhase(4, 310, 4, 300));
    assert.ok(p);
    assert.equal(p.split_type, 'negative');
    assert.equal(p.second_half_delta_s_per_km, -10);
  });

  it('withholds a pace delta under 8 s/km but still classifies the split', () => {
    const p = analyzePacing(twoPhase(4, 300, 4, 305)); // +1.7%, 5 s/km
    assert.ok(p);
    assert.equal(p.split_type, 'positive');
    assert.equal(p.second_half_delta_s_per_km, null);
    assert.equal(p.last_quarter_delta_s_per_km, null);
  });

  it('uses the ±1% boundary inclusively', () => {
    const p = analyzePacing(twoPhase(4, 300, 4, 303)); // exactly +1%
    assert.ok(p);
    assert.equal(p.split_type, 'positive');
    const q = analyzePacing(twoPhase(4, 300, 4, 302.7)); // +0.9%
    assert.ok(q);
    assert.equal(q.split_type, 'even');
  });

  it('detects a last-quarter fade', () => {
    const p = analyzePacing(twoPhase(6, 300, 2, 330)); // last 2 of 8 km +10%
    assert.ok(p);
    assert.equal(p.fade, true);
    assert.equal(p.last_quarter_delta_s_per_km, 30);
  });

  it('excludes a trailing partial split from the analysis', () => {
    const splits = twoPhase(4, 300, 4, 300);
    splits.push({
      split: 9,
      distance: 150, // partial — would read as a wild pace outlier
      moving_time: 90,
      average_speed: 150 / 90,
    });
    const p = analyzePacing(splits);
    assert.ok(p);
    assert.equal(p.split_type, 'even');
  });

  it('returns null when fewer than 4 usable splits', () => {
    assert.equal(analyzePacing(twoPhase(2, 300, 1, 300)), null);
    assert.equal(analyzePacing(undefined), null);
  });

  it('reports positive hr drift when HR rises at even pace', () => {
    const p = analyzePacing(twoPhase(4, 300, 4, 300, 150, 162));
    assert.ok(p);
    // EF drop = 1 − 150/162 ≈ 7.4%
    assert.ok(p.hr_drift_pct != null);
    assert.ok(Math.abs(p.hr_drift_pct - 7.4) < 0.2);
  });

  it('withholds hr drift when HR coverage is under 80%', () => {
    const splits = [
      ...twoPhase(4, 300, 1, 300, 150, 150),
      ...twoPhase(0, 300, 3, 300), // 3 of 8 without HR → 62.5% coverage
    ];
    const p = analyzePacing(splits);
    assert.ok(p);
    assert.equal(p.hr_drift_pct, null);
  });
});

function act(fields: Partial<StravaActivity>): StravaActivity {
  return { id: Math.floor(Math.random() * 1e9), name: 't', ...fields };
}

describe('computeLoadRatio', () => {
  it('computes acwr on relative effort when coverage is high', () => {
    const week = Array.from({ length: 3 }, () => act({ suffer_score: 50 }));
    const month = [
      ...week,
      ...Array.from({ length: 5 }, () => act({ suffer_score: 50 })),
    ];
    const r = computeLoadRatio(week, month);
    assert.ok(r);
    assert.equal(r.basis, 'relative_effort');
    assert.equal(r.acute_7d_load, 150);
    assert.equal(r.chronic_28d_weekly_load, 100);
    assert.equal(r.acwr, 1.5);
    assert.equal(r.classification, 'elevated');
  });

  it('falls back to duration when relative effort is patchy', () => {
    const month = [
      ...Array.from({ length: 4 }, () =>
        act({ suffer_score: 50, moving_time: 3600 }),
      ),
      ...Array.from({ length: 4 }, () => act({ moving_time: 3600 })),
    ];
    const week = month.slice(0, 2);
    const r = computeLoadRatio(week, month);
    assert.ok(r);
    assert.equal(r.basis, 'duration');
    assert.equal(r.acwr, 1); // 120 min vs 480/4 min
    assert.equal(r.classification, 'optimal');
  });

  it('returns null on sparse history or zero chronic load', () => {
    const three = Array.from({ length: 3 }, () => act({ suffer_score: 50 }));
    assert.equal(computeLoadRatio(three, three), null);
    const empty = Array.from({ length: 4 }, () => act({}));
    assert.equal(computeLoadRatio(empty, empty), null);
  });
});

describe('computeEfficiencyTrend', () => {
  const easyRun = (speed: number, hr: number): StravaActivity =>
    act({
      sport_type: 'Run',
      average_speed: speed,
      average_heartrate: hr,
      distance: 10_000,
      moving_time: 3000,
    });

  it("compares the current run's EF to the aerobic baseline", () => {
    const current = easyRun(3.0, 150);
    const baseline = [easyRun(3.0, 160), easyRun(3.0, 160), easyRun(3.0, 160)];
    const r = computeEfficiencyTrend(current, baseline, 200);
    assert.ok(r);
    assert.equal(r.current_ef, 1.2); // 180 / 150
    assert.equal(r.baseline_runs, 3);
    assert.ok(Math.abs(r.ef_vs_baseline_pct - 6.7) < 0.1);
    assert.equal(r.rank_among_recent, 1);
  });

  it('withholds an EF difference under 5% (single-run EF is noisy)', () => {
    const current = easyRun(3.0, 155);
    const baseline = [easyRun(3.0, 160), easyRun(3.0, 160), easyRun(3.0, 160)];
    assert.equal(computeEfficiencyTrend(current, baseline, 200), null); // +3.2%
  });

  it('ranks the current run among the baseline', () => {
    const current = easyRun(3.0, 164); // still aerobic (82% of 200)
    const baseline = [easyRun(3.0, 150), easyRun(3.0, 155), easyRun(3.0, 160)];
    const r = computeEfficiencyTrend(current, baseline, 200);
    assert.ok(r);
    assert.equal(r.rank_among_recent, 4); // worst of the four
  });

  it('returns null when the current run is not aerobic', () => {
    const hard = easyRun(4.0, 175); // 87.5% of max 200
    const baseline = [easyRun(3, 150), easyRun(3, 150), easyRun(3, 150)];
    assert.equal(computeEfficiencyTrend(hard, baseline, 200), null);
  });

  it('returns null with fewer than 3 aerobic baseline runs', () => {
    const current = easyRun(3.0, 150);
    const baseline = [
      easyRun(3.0, 160),
      easyRun(3.0, 160),
      act({
        sport_type: 'Ride',
        average_speed: 8,
        average_heartrate: 140,
        distance: 30_000,
        moving_time: 3600,
      }),
    ];
    assert.equal(computeEfficiencyTrend(current, baseline, 200), null);
  });

  it('returns null without an HR max reference', () => {
    const current = easyRun(3.0, 150);
    const baseline = [easyRun(3, 150), easyRun(3, 150), easyRun(3, 150)];
    assert.equal(computeEfficiencyTrend(current, baseline, null), null);
  });
});
