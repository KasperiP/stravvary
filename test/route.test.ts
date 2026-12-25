import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { compareSameRoute } from '../lib/route.js';
import type { StravaActivity } from '../lib/strava.js';
import { parseWeatherLine, type WeatherSummary } from '../lib/weather.js';

function run(paces: number[], description?: string): StravaActivity {
  return {
    id: 1,
    name: 'run',
    description: description ?? null,
    splits_metric: paces.map((moving_time, i) => ({
      split: i + 1,
      distance: 1000,
      moving_time,
    })),
  };
}

const weather: WeatherSummary = {
  temperatureC: -6,
  windMs: 3,
  humidityPct: 82,
  precipMm: 0,
  smartSymbol: 7,
  conditionFi: 'pilvistä',
  emoji: '☁️',
  window: {
    minTempC: -6,
    maxTempC: -6,
    maxWindMs: 3,
    maxGustMs: null,
    totalPrecipMm: 0,
    dominantConditionFi: 'pilvistä',
  },
};

const line = (temp: string, wind: number, precip = '❄️ Ei lumisadetta') =>
  `Oma teksti\n\n☁️ ${temp} °C, pilvistä 💨 ${wind} m/s 💧 82 % ${precip}\n\nAnalyysi.\n\n⚙️ x`;

describe('compareSameRoute', () => {
  const even = Array<number>(8).fill(280);

  it('shows where the time was gained', () => {
    const now = run([280, 280, 280, 280, 275, 275, 260, 260]);
    assert.deepEqual(
      compareSameRoute(now, run(even), null).pace_delta_by_quarter_s_per_km,
      [0, 0, -5, -20],
    );
  });

  it('omits the quarters when the difference is spread evenly', () => {
    const now = run(Array<number>(8).fill(265));
    assert.deepEqual(compareSameRoute(now, run(even), null), {});
  });

  it('includes the earlier weather only when clearly different', () => {
    const last = (d: string) =>
      compareSameRoute(run(even), run(even, d), weather).last_weather;
    assert.equal(last(line('−4', 4)), undefined);
    assert.equal(last(line('5', 3))?.temperature_c, 5);
    assert.equal(last(line('−6', 9))?.wind_ms, 9);
    assert.equal(last(line('−6', 3, '🌨️ Lumisadetta'))?.dry, false);
  });
});

describe('parseWeatherLine', () => {
  it('returns null without a weather line', () => {
    assert.equal(parseWeatherLine(null), null);
    assert.equal(parseWeatherLine('Kylmää, −6 °C'), null);
  });
});
