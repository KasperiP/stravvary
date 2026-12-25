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
      average_heartrate: 145,
      max_heartrate: 190, // becomes hr_max_reference (no DOB given)
    });
    const recent = [
      run(2, '2026-06-20T10:00:00Z', { average_heartrate: 155 }),
      run(3, '2026-06-22T10:00:00Z', { average_heartrate: 155 }),
      run(4, '2026-06-25T10:00:00Z', { average_heartrate: 155 }),
    ];
    const ctx = buildTrainingContext(current, recent, NOW, null);
    assert.equal(ctx.hr_max_reference, 190);
    assert.ok(ctx.efficiency);
    assert.equal(ctx.efficiency.baseline_runs, 3);
    assert.equal(ctx.efficiency.current_ef, 1.24); // (3 × 60) / 145
    // 1.241 vs 180/155 = 1.161 → ≈ +6.9%
    assert.ok(Math.abs(ctx.efficiency.ef_vs_baseline_pct - 6.9) < 0.1);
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

describe('buildTrainingContext recent history and route matching', () => {
  const tampere: [number, number] = [61.4978, 23.761];

  it('lists the last 10 days newest first, with hard flags and other sports', () => {
    const current = run(1, '2026-07-08T10:00:00Z', { max_heartrate: 190 });
    const recent = [
      run(2, '2026-06-20T10:00:00Z'), // outside 10 days
      run(3, '2026-07-01T10:00:00Z', { average_heartrate: 170 }), // hard (≥85%)
      run(4, '2026-07-07T18:00:00Z', { average_heartrate: 140 }),
      run(5, '2026-07-06T18:00:00Z', { sport_type: 'Ride', distance: 30_000 }),
    ];
    const ctx = buildTrainingContext(current, recent, NOW, null);
    assert.deepEqual(
      ctx.recent_runs.map((r) => r.days_ago),
      [1, 2, 7],
    );
    assert.equal(ctx.recent_runs[0]?.hard, undefined);
    assert.equal(ctx.recent_runs[0]?.avg_hr, 140);
    assert.equal(ctx.recent_runs[1]?.sport, 'Ride');
    assert.equal(ctx.recent_runs[2]?.hard, true);
    assert.equal(ctx.week_to_date.active_days, 3); // Mon 6th, Tue 7th, Wed 8th
  });

  it('matches the same route and compares to the latest match', () => {
    const current = run(1, '2026-07-08T10:00:00Z', {
      start_latlng: tampere,
      distance: 12_000,
      total_elevation_gain: 60,
      average_speed: 1000 / 270,
      average_heartrate: 146,
    });
    const recent = [
      run(2, '2026-07-01T10:00:00Z', {
        start_latlng: [61.4985, 23.7615], // ~90 m away
        distance: 12_200,
        total_elevation_gain: 55,
        average_speed: 1000 / 280,
        average_heartrate: 150,
      }),
      run(3, '2026-06-25T10:00:00Z', {
        start_latlng: tampere,
        distance: 12_100,
        total_elevation_gain: 62,
        average_speed: 1000 / 275,
      }),
      run(4, '2026-07-03T10:00:00Z', {
        start_latlng: tampere,
        distance: 20_000, // different route
        total_elevation_gain: 60,
      }),
      run(5, '2026-07-04T10:00:00Z', {
        start_latlng: [61.52, 23.76], // ~2.5 km away
        distance: 12_000,
        total_elevation_gain: 60,
      }),
    ];
    const ctx = buildTrainingContext(current, recent, NOW, null);
    assert.ok(ctx.same_route);
    assert.equal(ctx.same_route.matches, 2);
    assert.equal(ctx.same_route.last.days_ago, 7);
    assert.equal(ctx.same_route.pace_delta_s_per_km, -10);
    assert.equal(ctx.same_route.hr_delta_bpm, -4);
  });

  it('compares pace against similar-distance peers and ranks distance', () => {
    const current = run(1, '2026-07-08T10:00:00Z', {
      distance: 24_000,
      average_speed: 3.4,
      average_cadence: 86,
    });
    const recent = [
      run(2, '2026-06-20T10:00:00Z', {
        distance: 10_000,
        average_speed: 3.8,
        average_cadence: 82,
      }),
      run(3, '2026-06-22T10:00:00Z', {
        distance: 10_000,
        average_speed: 3.8,
        average_cadence: 82,
      }),
      run(4, '2026-06-24T10:00:00Z', {
        distance: 22_000,
        average_speed: 3.4,
        average_cadence: 82,
      }),
      run(5, '2026-06-26T10:00:00Z', {
        distance: 20_000,
        average_speed: 3.4,
        average_cadence: 82,
      }),
      run(6, '2026-06-28T10:00:00Z', {
        distance: 26_000,
        average_speed: 3.4,
        average_cadence: 82,
      }),
    ];
    const ctx = buildTrainingContext(current, recent, NOW, null);
    const cmp = ctx.comparison_same_sport_rolling_28d;
    assert.ok(cmp);
    assert.equal(cmp.similar_distance_peers, true);
    assert.equal(cmp.sample_size, 3);
    assert.equal(cmp.speed_vs_recent_avg_pct, 0);
    assert.equal(cmp.distance_rank_28d, '2nd longest');
    assert.equal(cmp.cadence_vs_recent_spm, 8);
  });

  it('falls back to all same-sport runs when few are of similar distance', () => {
    const current = run(1, '2026-07-08T10:00:00Z', { distance: 24_000 });
    const recent = [
      run(2, '2026-06-20T10:00:00Z', { distance: 10_000 }),
      run(3, '2026-06-22T10:00:00Z', { distance: 10_000 }),
    ];
    const cmp = buildTrainingContext(
      current,
      recent,
      NOW,
      null,
    ).comparison_same_sport_rolling_28d;
    assert.ok(cmp);
    assert.equal(cmp.similar_distance_peers, false);
    assert.equal(cmp.sample_size, 2);
    assert.equal(cmp.distance_rank_28d, undefined); // too few to rank
  });

  it('reports milestones against the longer history', () => {
    const current = run(1, '2026-07-08T10:00:00Z', {
      distance: 24_000,
      average_speed: 3.5,
    });
    const recent = [
      run(2, '2026-05-01T10:00:00Z', { distance: 25_000, average_speed: 3.0 }), // 68 days back
      run(3, '2026-06-20T10:00:00Z', { distance: 10_000, average_speed: 3.6 }), // faster, 18 days back
      run(4, '2026-07-01T10:00:00Z', { distance: 12_000, average_speed: 3.0 }),
    ];
    const ctx = buildTrainingContext(current, recent, NOW, null, 90);
    assert.equal(ctx.history_days, 90);
    assert.ok(ctx.milestones);
    assert.equal(ctx.milestones.longest_run_since_days, 68);
    assert.equal(ctx.milestones.fastest_10k_plus_since_days, undefined); // beaten 18 days ago
  });

  it('matches a route months back and flags the fastest run on it', () => {
    const at = { start_latlng: tampere };
    const current = run(1, '2026-07-08T10:00:00Z', {
      ...at,
      average_speed: 3.5,
    });
    const slow = [
      run(2, '2026-02-08T10:00:00Z', at),
      run(3, '2025-12-08T10:00:00Z', at),
    ];
    const route = (third: StravaActivity) =>
      buildTrainingContext(current, [...slow, third], NOW, null, 400)
        .same_route;
    const best = route(run(4, '2025-10-08T10:00:00Z', at));
    assert.equal(best?.matches, 3);
    assert.equal(best?.last.days_ago, 150);
    assert.equal(best?.fastest_of_matches, true);
    const fast = run(4, '2025-10-08T10:00:00Z', { ...at, average_speed: 3.6 });
    const twoBeaten = route(fast);
    assert.equal(twoBeaten?.fastest_of_matches, undefined);
    assert.equal(twoBeaten?.fastest_since_days, undefined);
    slow.push(run(5, '2026-01-08T10:00:00Z', at));
    assert.equal(route(fast)?.fastest_since_days, 273);
  });

  it('claims nothing for a slower run after a long break from the route', () => {
    const at = { start_latlng: tampere };
    const past = ['2026-04-01', '2026-03-01', '2026-02-01'].map((d, i) =>
      run(i + 2, `${d}T10:00:00Z`, { ...at, average_speed: 3.6 }),
    );
    const current = run(1, '2026-07-08T10:00:00Z', at);
    const match = buildTrainingContext(
      current,
      past,
      NOW,
      null,
      400,
    ).same_route;
    assert.equal(match?.matches, 3);
    assert.equal(match?.fastest_since_days, undefined);
  });

  it('drops an implausible HR comparison on the same route', () => {
    const at = { start_latlng: tampere };
    const current = run(1, '2026-07-08T10:00:00Z', {
      ...at,
      average_heartrate: 155,
    });
    const past = [
      run(2, '2026-07-01T10:00:00Z', { ...at, average_heartrate: 98 }),
    ];
    const match = buildTrainingContext(current, past, NOW, null).same_route;
    assert.equal(match?.hr_delta_bpm, null);
    assert.equal(match?.last.avg_hr, undefined);
  });

  it('reports passing last year’s month only on the run that crosses it', () => {
    const current = run(1, '2026-07-08T10:00:00Z', { distance: 20_000 });
    const lastJuly = run(2, '2025-07-31T10:00:00Z', { distance: 60_000 });
    const passed = (km: number) =>
      buildTrainingContext(
        current,
        [lastJuly, run(3, '2026-07-02T10:00:00Z', { distance: km * 1000 })],
        NOW,
        null,
        400,
      ).milestones?.passed_last_year_month_km;
    assert.equal(passed(30), undefined); // 50 km, not there yet
    assert.equal(passed(45), 60);
    assert.equal(passed(70), undefined); // already past before this run
  });

  it('claims no milestones without any history', () => {
    const current = run(1, '2026-07-08T10:00:00Z', { distance: 30_000 });
    const ctx = buildTrainingContext(current, [], NOW, null, 400);
    assert.equal(ctx.milestones, null);
  });

  it('caps a milestone at the history length when nothing beat it', () => {
    const current = run(1, '2026-07-08T10:00:00Z', { distance: 30_000 });
    const recent = [run(2, '2026-06-20T10:00:00Z', { distance: 12_000 })];
    const ctx = buildTrainingContext(current, recent, NOW, null, 90);
    assert.equal(ctx.milestones?.longest_run_since_days, 90);
  });

  it('flags the biggest week when it beats at least 4 prior weeks', () => {
    // Wed 8 July; prior weeks start Mon 29 Jun, 22 Jun, 15 Jun, 8 Jun, 1 Jun.
    const current = run(1, '2026-07-08T10:00:00Z', { distance: 20_000 });
    const recent = [
      run(2, '2026-07-06T10:00:00Z', { distance: 40_000 }), // this week → 60 km
      run(3, '2026-06-30T10:00:00Z', { distance: 50_000 }),
      run(4, '2026-06-23T10:00:00Z', { distance: 50_000 }),
      run(5, '2026-06-16T10:00:00Z', { distance: 50_000 }),
      run(6, '2026-06-09T10:00:00Z', { distance: 50_000 }),
      run(7, '2026-06-02T10:00:00Z', { distance: 70_000 }), // bigger → stop
    ];
    const ctx = buildTrainingContext(current, recent, NOW, null, 90);
    assert.equal(ctx.milestones?.biggest_week_since_weeks, 4);
  });
});
