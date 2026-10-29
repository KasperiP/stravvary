import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { buildTrainingContext } from '../lib/context.js';
import { buildAnalysisPayload, detectRaceCandidate } from '../lib/claude.js';
import type { StravaActivity, StravaSplit } from '../lib/strava.js';
import type { StreamMetrics } from '../lib/streams.js';

const NOW = new Date('2026-07-08T12:00:00Z');

/** 8 even 1 km splits with HR stepping up mid-run (drift ≈ 7.4%). */
function driftingSplits(): StravaSplit[] {
  return Array.from({ length: 8 }, (_, i) => ({
    split: i + 1,
    distance: 1000,
    moving_time: 300,
    average_speed: 1000 / 300,
    average_heartrate: i < 4 ? 150 : 162,
  }));
}

function activity(fields: Partial<StravaActivity> = {}): StravaActivity {
  return {
    id: 1,
    name: 'Morning Run',
    sport_type: 'Run',
    start_date_local: '2026-07-08T10:00:00Z',
    distance: 8000,
    moving_time: 2400,
    average_speed: 1000 / 300,
    ...fields,
  };
}

const emptyStreamMetrics: StreamMetrics = {
  decoupling_pct: null,
  gap_min_per_km: null,
  gap_vs_pace_pct: null,
  fastest_1min_pace: null,
  fastest_1min_at_min: null,
  surge_count: null,
  terminal_fade_pct: null,
};

function pacingOf(payload: Record<string, unknown>): Record<string, unknown> {
  const current = payload.current_activity as Record<string, unknown>;
  return current.pacing as Record<string, unknown>;
}

describe('buildAnalysisPayload', () => {
  const context = (a: StravaActivity) => buildTrainingContext(a, [], NOW, null);

  it('prefers stream decoupling over the splits hr-drift proxy', () => {
    const a = activity({ splits_metric: driftingSplits() });
    const payload = buildAnalysisPayload(a, context(a), {
      streamMetrics: { ...emptyStreamMetrics, decoupling_pct: 8.5 },
    });
    const pacing = pacingOf(payload);
    assert.equal(pacing.decoupling_pct, 8.5);
    assert.ok(!('hr_drift_pct' in pacing));
  });

  it('falls back to the splits hr-drift proxy without streams', () => {
    const a = activity({ splits_metric: driftingSplits() });
    const pacing = pacingOf(buildAnalysisPayload(a, context(a), {}));
    assert.ok(!('decoupling_pct' in pacing));
    assert.ok(Math.abs((pacing.hr_drift_pct as number) - 7.4) < 0.2);
  });

  it('never serializes fade: false', () => {
    const a = activity({ splits_metric: driftingSplits() }); // even pace, no fade
    const pacing = pacingOf(buildAnalysisPayload(a, context(a), {}));
    assert.ok(!('fade' in pacing));
    assert.equal(pacing.split_type, 'even');
  });

  it('withholds stream decoupling under 5% and does not fall back to drift', () => {
    const a = activity({ splits_metric: driftingSplits() });
    const pacing = pacingOf(
      buildAnalysisPayload(a, context(a), {
        streamMetrics: { ...emptyStreamMetrics, decoupling_pct: 2.1 },
      }),
    );
    assert.ok(!('decoupling_pct' in pacing));
    assert.ok(!('hr_drift_pct' in pacing));
  });

  it('drops 1 km auto-laps that mirror the splits, keeps manual laps', () => {
    const lap = (distance: number) => ({ distance, average_speed: 3.3 });
    const auto = activity({
      splits_metric: driftingSplits(),
      laps: [...Array.from({ length: 8 }, () => lap(1000)), lap(120)],
    });
    const autoCurrent = buildAnalysisPayload(auto, context(auto), {})
      .current_activity as Record<string, unknown>;
    assert.ok(!('laps' in autoCurrent));

    const manual = activity({
      splits_metric: driftingSplits(),
      laps: [lap(2000), lap(1000), lap(400), lap(1000), lap(400), lap(3200)],
    });
    const manualCurrent = buildAnalysisPayload(manual, context(manual), {})
      .current_activity as Record<string, unknown>;
    assert.equal((manualCurrent.laps as unknown[]).length, 6);
  });

  it('passes previous summaries through, and omits them when empty', () => {
    const a = activity();
    const payload = buildAnalysisPayload(a, context(a), {
      previousSummaries: [{ days_ago: 2, text: 'Edellinen analyysi.' }],
    });
    assert.deepEqual(payload.previous_summaries, [
      { days_ago: 2, text: 'Edellinen analyysi.' },
    ]);
    const bare = buildAnalysisPayload(a, context(a), {});
    assert.ok(!('previous_summaries' in bare));
  });

  it('omits the pacing block entirely without splits or streams', () => {
    const a = activity();
    const payload = buildAnalysisPayload(a, context(a), {});
    const current = payload.current_activity as Record<string, unknown>;
    assert.ok(!('pacing' in current));
  });

  it('maps athlete HR zones and leaves the top zone open-ended', () => {
    const a = activity();
    const payload = buildAnalysisPayload(a, context(a), {
      athleteHrZones: [
        { min: 0, max: 120 },
        { min: 120, max: 150 },
        { min: 150, max: -1 },
      ],
    });
    const zones = payload.athlete_hr_zones as Array<Record<string, unknown>>;
    assert.equal(zones.length, 3);
    assert.deepEqual(zones[0], { zone: 1, min_bpm: 0, max_bpm: 120 });
    assert.deepEqual(zones[2], { zone: 3, min_bpm: 150 }); // no max_bpm
  });

  it('omits athlete_hr_zones when the fetch came back empty', () => {
    const a = activity();
    const payload = buildAnalysisPayload(a, context(a), {
      athleteHrZones: null,
    });
    assert.ok(!('athlete_hr_zones' in payload));
  });
});

describe('detectRaceCandidate', () => {
  const context = (a: StravaActivity) => buildTrainingContext(a, [], NOW, null);

  it('flags a hard run at a standard distance', () => {
    const a = activity({
      name: 'Evening Run',
      distance: 21_250,
      average_heartrate: 172,
      max_heartrate: 185, // hr_max_reference without DOB
    });
    const r = detectRaceCandidate(a, context(a));
    assert.ok(r);
    assert.equal(r.standard_distance, 'half marathon');
    assert.ok(r.signals.includes('hard effort'));
  });

  it('flags a standard distance with several best-effort PRs', () => {
    const a = activity({
      distance: 21_105,
      best_efforts: [
        { name: '5K', elapsed_time: 1054, pr_rank: 1 },
        { name: '10K', elapsed_time: 2130, pr_rank: 1 },
        { name: 'Half-Marathon', elapsed_time: 4530, pr_rank: 2 },
      ],
    });
    const r = detectRaceCandidate(a, context(a));
    assert.ok(r);
    assert.ok(r.signals.includes('3 best-effort PRs'));
  });

  it('ignores the activity name (it is a watch default at summary time)', () => {
    const a = activity({ name: 'Tampere juoksee 1:15:30', distance: 12_000 });
    assert.equal(detectRaceCandidate(a, context(a)), null);
  });

  it('needs three weak signals when there is no strong one', () => {
    // Sunday 10:00 10 km easy run: standard distance + weekend + on the hour.
    const sunday = activity({
      name: 'Morning Run',
      distance: 10_050,
      start_date_local: '2026-07-05T10:00:10Z',
    });
    assert.ok(detectRaceCandidate(sunday, context(sunday)));
    // Same run on a Tuesday evening at 18:23: only the distance.
    const tuesday = activity({
      name: 'Evening Run',
      distance: 10_050,
      start_date_local: '2026-07-07T18:23:10Z',
    });
    assert.equal(detectRaceCandidate(tuesday, context(tuesday)), null);
  });

  it('treats any run beyond a marathon or over 5 h as an ultra candidate', () => {
    const fiftyK = activity({ distance: 50_300, moving_time: 4 * 3600 });
    assert.equal(
      detectRaceCandidate(fiftyK, context(fiftyK))?.standard_distance,
      'ultra',
    );
    const twelveHours = activity({ distance: 38_000, moving_time: 12 * 3600 });
    const r = detectRaceCandidate(twelveHours, context(twelveHours));
    assert.equal(r?.standard_distance, 'ultra');
    assert.ok(r?.signals.includes('ultra duration (5 h or more moving)'));
    const marathon = activity({ distance: 42_600, moving_time: 3 * 3600 });
    assert.equal(detectRaceCandidate(marathon, context(marathon)), null); // easy, not hard
  });

  it('puts race_candidate in the payload only when detected', () => {
    const plain = activity();
    assert.ok(
      !('race_candidate' in buildAnalysisPayload(plain, context(plain), {})),
    );
    const race = activity({
      distance: 42_400,
      average_heartrate: 172,
      max_heartrate: 185,
    });
    assert.ok(
      'race_candidate' in buildAnalysisPayload(race, context(race), {}),
    );
  });
});
