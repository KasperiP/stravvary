// Core activity-processing pipeline, shared by the webhook (automatic, on
// activity create) and /api/retry (manual re-run after a failure).
//
// Idempotent: if the activity already carries the summary marker the run is a
// no-op, so reprocessing an activity can never double-post.

import { degenerateActivityNote, generateSummary } from './openai.js';
import {
  getAccessToken,
  getActivity,
  isRunSport,
  updateActivityDescription,
} from './strava.js';
import { composeSummaryBlock, gatherSummaryInputs, MARKER } from './summary.js';
import { notifySummaryAdded } from './telegram.js';
import { getRunWeather } from './weather.js';

export type ProcessOutcome =
  'summary-added' | 'already-summarized' | 'not-a-run';

export async function processActivity(
  activityId: number,
  startedAt: number,
): Promise<ProcessOutcome> {
  const accessToken = await getAccessToken();
  const activity = await getActivity(activityId, accessToken);

  // Skip if we already added a summary (belt-and-suspenders with the create-only filter).
  if (activity.description?.includes(MARKER)) return 'already-summarized';

  // This app analyzes running only — skip rides, swims, etc. entirely (no write).
  const sport = activity.sport_type ?? activity.type;
  if (!isRunSport(sport)) {
    console.log(
      `[webhook] Activity ${activityId} is ${sport ?? 'unknown'}, not a run — skipping`,
    );
    return 'not-a-run';
  }

  // Weather for the run's location/time (Finland only). Best-effort — never let
  // a weather hiccup block the summary. Fetched here so it's available on both
  // the normal and the degenerate-recording paths.
  const weather = await getRunWeather(activity).catch((err: unknown) => {
    console.warn('[webhook] Could not fetch weather', err);
    return null;
  });

  // Broken/test recordings (near-zero distance and duration) get an honest note
  // instead of a fabricated analysis — and we skip the context + OpenAI calls.
  const degenerate = degenerateActivityNote(activity);
  let body: string;
  let usedAi = false;
  if (degenerate != null) {
    body = degenerate;
  } else {
    const { context, extras } = await gatherSummaryInputs(
      activityId,
      activity,
      accessToken,
      {
        weather,
        onWarn: (msg, err) => console.warn(`[webhook] ${msg}`, err),
      },
    );
    body = await generateSummary(activity, context, extras);
    usedAi = true;
  }

  // If the athlete already wrote a description, keep it and put the robot
  // block below it.
  const summaryBlock = composeSummaryBlock(weather, body, usedAi);

  const newDescription = activity.description
    ? `${activity.description}\n\n${summaryBlock}`
    : summaryBlock;

  await updateActivityDescription(activityId, newDescription, accessToken);
  console.log(`[webhook] Added AI summary to activity ${activityId}`);

  // Forward the summary to Telegram with the total processing time. Best-effort
  // and self-contained: notifySummaryAdded never throws, so a Telegram hiccup
  // can't turn a successful write into a spurious failure notification.
  await notifySummaryAdded({
    activityId,
    activityName: activity.name,
    summary: summaryBlock,
    elapsedMs: Date.now() - startedAt,
  });
  return 'summary-added';
}
