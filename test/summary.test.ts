import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { athleteNote, extractSummaryBody, MARKER } from '../lib/summary.js';

const WEATHER = '☁️ 6 °C, pilvistä 💨 3 m/s 💧 82 % 🌧️ Ei sadetta';
const BODY = 'Kasperin lenkki kiihtyi loppua kohti.';
const FINISHER = `${MARKER} Automaattinen yhteenveto / Säätiedot: Ilmatieteen laitos`;

describe('description splitting', () => {
  it('returns the whole description as the note when there is no block', () => {
    assert.equal(athleteNote('Pimeys yllätti'), 'Pimeys yllätti');
    assert.equal(extractSummaryBody('Pimeys yllätti'), null);
    assert.equal(athleteNote(null), undefined);
  });

  it('separates the note, weather line and body of a summarized description', () => {
    const d = `Pimeys yllätti\n\n${WEATHER}\n\n${BODY}\n\n${FINISHER}`;
    assert.equal(athleteNote(d), 'Pimeys yllätti');
    assert.equal(extractSummaryBody(d), BODY);
  });

  it('handles a block without weather and without a note', () => {
    assert.equal(extractSummaryBody(`${BODY}\n\n${FINISHER}`), BODY);
    assert.equal(athleteNote(`${BODY}\n\n${FINISHER}`), undefined);
    assert.equal(
      athleteNote(`${WEATHER}\n\n${BODY}\n\n${FINISHER}`),
      undefined,
    );
  });
});
