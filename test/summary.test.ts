import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { extractSummaryBody, MARKER } from '../lib/summary.js';

const WEATHER = '☁️ 6 °C, pilvistä 💨 3 m/s 💧 82 % 🌧️ Ei sadetta';
const BODY = 'Kasperin lenkki kiihtyi loppua kohti.';
const FINISHER = `${MARKER} Automaattinen yhteenveto / Säätiedot: Ilmatieteen laitos`;

describe('extractSummaryBody', () => {
  it('returns null when there is no block', () => {
    assert.equal(extractSummaryBody('Pimeys yllätti'), null);
    assert.equal(extractSummaryBody(null), null);
  });

  it('finds the body under an athlete note and a weather line', () => {
    const d = `Pimeys yllätti\n\n${WEATHER}\n\n${BODY}\n\n${FINISHER}`;
    assert.equal(extractSummaryBody(d), BODY);
  });

  it('handles a block without weather', () => {
    assert.equal(extractSummaryBody(`${BODY}\n\n${FINISHER}`), BODY);
  });

  it('never mistakes the weather line for the body', () => {
    assert.equal(extractSummaryBody(`${WEATHER}\n\n${FINISHER}`), null);
  });
});
