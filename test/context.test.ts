import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { buildTrainingContext } from '../lib/context.js';
import type { StravaActivity } from '../lib/strava.js';

const NOW = new Date('2026-07-08T12:00:00Z');

function run(
  id: number,
  startLocal: string,
  fields: Partial<StravaActivity> = {},
): StravaActivity {
  return {
    id,
    name: `run ${id}`,
    sport_type: 'Run',
    start_date_local: startLocal,
    distance: 10_000,
    moving_time: 3000,
    average_speed: 3.0,
    ...fields,
  };
}

describe('buildTrainingContext load/efficiency wiring', () => {
  it('computes the load ratio with the current activity in the 7d window', () => {
    const current = run(1, '2026-07-08T10:00:00Z', {
      suffer_score: 100,
      max_heartrate: 190,
    });
    // Three past runs 13–18 days back: inside 28d, outside 7d.
    const recent = [
      run(2, '2026-06-20T10:00:00Z', { suffer_score: 100 }),
      run(3, '2026-06-22T10:00:00Z', { suffer_score: 100 }),
      run(4, '2026-06-25T10:00:00Z', { suffer_score: 100 }),
    ];
    const ctx = buildTrainingContext(current, recent, NOW, null);
    assert.ok(ctx.load);
    assert.equal(ctx.load.basis, 'relative_effort');
    assert.equal(ctx.load.acute_7d_load, 100); // the current run only
    assert.equal(ctx.load.chronic_28d_weekly_load, 100); // 400 / 4
    assert.equal(ctx.load.acwr, 1);
    assert.equal(ctx.load.classification, 'optimal');
  });

  it('compares EF against the recent aerobic baseline', () => {
    const current = run(1, '2026-07-08T10:00:00Z', {
      average_heartrate: 150,
      max_heartrate: 190, // becomes hr_max_reference (no DOB given)
    });
    const recent = [
      run(2, '2026-06-20T10:00:00Z', { average_heartrate: 152 }),
      run(3, '2026-06-22T10:00:00Z', { average_heartrate: 152 }),
      run(4, '2026-06-25T10:00:00Z', { average_heartrate: 152 }),
    ];
    const ctx = buildTrainingContext(current, recent, NOW, null);
    assert.equal(ctx.hr_max_reference, 190);
    assert.ok(ctx.efficiency);
    assert.equal(ctx.efficiency.baseline_runs, 3);
    assert.equal(ctx.efficiency.current_ef, 1.2); // (3 × 60) / 150
    // 1.2 vs 180/152 ≈ 1.18 → ≈ +1.3%
    assert.ok(Math.abs(ctx.efficiency.ef_vs_baseline_pct - 1.3) < 0.1);
  });

  it('does not count an easy run with a single HR spike as hard', () => {
    // hr_max_reference 190; an easy run whose max touches 175 (92%) but whose
    // average stays at easy-run level (72%) is not a hard session.
    const current = run(1, '2026-07-08T10:00:00Z', {
      average_heartrate: 137,
      max_heartrate: 175,
    });
    const recent = [
      run(2, '2026-07-07T10:00:00Z', {
        average_heartrate: 140,
        max_heartrate: 190,
      }),
    ];
    const ctx = buildTrainingContext(current, recent, NOW, null);
    assert.equal(ctx.hr_max_reference, 190);
    assert.equal(ctx.current_is_high_intensity, false);
    assert.equal(ctx.week_to_date.high_intensity_sessions, 0);
  });

  it('counts sustained and interval sessions as hard', () => {
    // Sustained: average 165 = 87% of the 190 reference.
    const current = run(1, '2026-07-08T10:00:00Z', {
      average_heartrate: 165,
      max_heartrate: 178,
    });
    // Intervals: near-max peak (190) with the average still well above easy (81%).
    const recent = [
      run(2, '2026-07-07T10:00:00Z', {
        average_heartrate: 154,
        max_heartrate: 190,
      }),
    ];
    const ctx = buildTrainingContext(current, recent, NOW, null);
    assert.equal(ctx.current_is_high_intensity, true);
    assert.equal(ctx.week_to_date.high_intensity_sessions, 2);
  });

  it('returns null blocks when history is too sparse', () => {
    const current = run(1, '2026-07-08T10:00:00Z', { suffer_score: 100 });
    const ctx = buildTrainingContext(current, [], NOW, null);
    assert.equal(ctx.load, null);
    assert.equal(ctx.efficiency, null);
  });
});
