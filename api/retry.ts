// Manual reprocessing endpoint: re-run the summary pipeline for one activity
// after the automatic webhook run failed (e.g. a transient Claude API error).
//
//   GET /api/retry?id=<activityId>&token=<STRAVA_VERIFY_TOKEN>
//
// The Telegram failure notification includes this link ready-made. Safe to hit
// repeatedly: processActivity skips activities that already carry the summary
// marker, so a retry can never double-post. Runs synchronously and reports the
// outcome in the response (the usual success Telegram message is sent too).

import type { VercelRequest, VercelResponse } from '@vercel/node';
import { processActivity, type ProcessOutcome } from '../lib/process.js';
import { StravaAuthError } from '../lib/strava.js';

const OUTCOME_TEXT: Record<ProcessOutcome, string> = {
  'summary-added': 'Summary added.',
  'already-summarized': 'Activity already has a summary — nothing to do.',
  'not-a-run': 'Activity is not a run — skipped.',
};

export default async function handler(
  req: VercelRequest,
  res: VercelResponse,
): Promise<void> {
  const expected = process.env.STRAVA_VERIFY_TOKEN;
  if (!expected || firstValue(req.query['token']) !== expected) {
    res.status(403).json({ error: 'invalid token' });
    return;
  }

  const activityId = Number(firstValue(req.query['id']));
  if (!Number.isInteger(activityId) || activityId <= 0) {
    res.status(400).json({ error: 'missing or invalid ?id=<activityId>' });
    return;
  }

  try {
    const outcome = await processActivity(activityId, Date.now());
    res.status(200).json({ ok: true, outcome, message: OUTCOME_TEXT[outcome] });
  } catch (err) {
    console.error(`[retry] Failed to process activity ${activityId}`, err);
    const message = err instanceof Error ? err.message : String(err);
    res.status(502).json({
      ok: false,
      error: message,
      hint:
        err instanceof StravaAuthError
          ? 'Strava auth is broken — re-authorize at /api/auth.'
          : 'Retry again in a moment, or check the function logs.',
    });
  }
}

/** Query params can arrive as string | string[]; take the first value. */
function firstValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}
