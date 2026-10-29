import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { buildTrainingContext } from '../lib/context.js';
import { buildAnalysisPayload } from '../lib/claude.js';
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

  it('passes the athlete note and previous summaries through', () => {
    const a = activity();
    const payload = buildAnalysisPayload(a, context(a), {
      athleteNote: 'Pimeys yllätti',
      previousSummaries: [{ days_ago: 2, text: 'Edellinen analyysi.' }],
    });
    assert.equal(payload.athlete_note, 'Pimeys yllätti');
    assert.deepEqual(payload.previous_summaries, [
      { days_ago: 2, text: 'Edellinen analyysi.' },
    ]);
    const bare = buildAnalysisPayload(a, context(a), {});
    assert.ok(!('athlete_note' in bare));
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
