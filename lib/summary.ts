// Shared summary orchestration for api/webhook.ts and scripts/preview.ts:
// gathering everything the model needs from Strava and composing the final
// description block. The Claude call itself stays with the callers (preview
// captures the payload between gather and generate). No Telegram, no fs.

import { buildTrainingContext, type TrainingContext } from './context.js';
import type { PreviousSummary, SummaryExtras } from './claude.js';
import {
  getActivity,
  getActivityStreams,
  getActivityZones,
  getAthlete,
  getAthleteZones,
  isRunSport,
  listAthleteActivities,
  type StravaActivity,
  type StravaStreamSet,
} from './strava.js';
import { analyzeStreams, type StreamMetrics } from './streams.js';
import { formatWeatherLine, type WeatherSummary } from './weather.js';

// History to fetch for the training context: the calendar month and rolling
// 28-day baseline need ~5 weeks; the longer tail feeds the milestone facts
// ("longest run in 90 days", "biggest week in 8 weeks").
const CONTEXT_WINDOW_DAYS = 90;

// How many earlier runs' summaries the model sees, so it can avoid repeating
// their angle/phrasing and refer back to them. Each costs one Strava call.
const PREVIOUS_SUMMARIES = 3;

export const MARKER = '⚙️'; // marks activities we already summarized, so we never double-process

// The runner's date of birth (ISO YYYY-MM-DD), used to derive an age-based max-HR
// estimate for training-zone classification. Override with the RUNNER_DOB env var.
const DEFAULT_RUNNER_DOB = '2002-01-30';

/** Everything generateSummary/buildAnalysisPayload need, plus caller diagnostics. */
export interface SummaryInputs {
  context: TrainingContext;
  extras: SummaryExtras;
  /** How many recent activities informed the context (for progress logging). */
  recentCount: number;
  /** Whether raw streams existed (streamMetrics can still be null). */
  hasStreams: boolean;
}

export interface GatherOptions {
  now?: Date;
  /** Weather fetched by the caller (it's needed before the degenerate check). */
  weather?: WeatherSummary | null;
  /** Called once per failed best-effort fetch; default is to stay silent. */
  onWarn?: (message: string, error: unknown) => void;
}

/**
 * Pull recent-training context (name + last ~5 weeks, covering the calendar
 * week/month to date and a rolling 28-day baseline), this run's HR time-in-zone,
 * the athlete's configured zone boundaries and the raw streams so the summary
 * can reason about patterns and intensity, not just this one workout. All
 * best-effort: if any call fails we still generate a summary from whatever
 * we have.
 */
export async function gatherSummaryInputs(
  activityId: number,
  activity: StravaActivity,
  accessToken: string,
  options: GatherOptions = {},
): Promise<SummaryInputs> {
  const now = options.now ?? new Date();
  const onWarn = options.onWarn ?? (() => {});
  const after = Math.floor(now.getTime() / 1000) - CONTEXT_WINDOW_DAYS * 86_400;

  const recentPromise = listAthleteActivities(accessToken, { after }).catch(
    (err: unknown) => {
      onWarn('Could not fetch recent activities', err);
      return [] as StravaActivity[];
    },
  );
  // Previous runs' details (for their summaries) depend on the list, but run
  // alongside the other fetches rather than after all of them.
  const previousPromise = recentPromise.then((recent) =>
    fetchPreviousSummaries(activity, recent, accessToken, onWarn),
  );

  const [athlete, recent, zones, athleteHrZones, streams, previousSummaries] =
    await Promise.all([
      getAthlete(accessToken).catch((err: unknown) => {
        onWarn('Could not fetch athlete profile', err);
        return null;
      }),
      recentPromise,
      getActivityZones(activityId, accessToken).catch((err: unknown) => {
        onWarn('Could not fetch HR zones', err);
        return null;
      }),
      getAthleteZones(accessToken).catch((err: unknown) => {
        onWarn('Could not fetch athlete zones', err);
        return null;
      }),
      getActivityStreams(activityId, accessToken).catch((err: unknown) => {
        onWarn('Could not fetch streams', err);
        return null;
      }),
      previousPromise,
    ]);

  return {
    context: buildTrainingContext(
      activity,
      recent,
      now,
      resolveRunnerDob(),
      CONTEXT_WINDOW_DAYS,
    ),
    extras: {
      athleteFirstName: athlete?.firstname,
      timeInZones: zones,
      athleteHrZones,
      weather: options.weather ?? null,
      streamMetrics: safeAnalyzeStreams(streams, activity, onWarn),
      athleteNote: athleteNote(activity.description),
      previousSummaries,
    },
    recentCount: recent.length,
    hasStreams: streams != null,
  };
}

/**
 * Compose the description block: one-row weather (optional), the AI analysis
 * (no title), then a credits/marker finisher — blank line between each.
 */
export function composeSummaryBlock(
  weather: WeatherSummary | null,
  body: string,
  usedAi: boolean,
): string {
  const parts: string[] = [];
  if (weather) parts.push(formatWeatherLine(weather));
  parts.push(body);
  parts.push(buildFinisher(Boolean(weather), usedAi));
  return parts.join('\n\n');
}

/**
 * Credits + robot-marker line that closes every summary. The ⚙️ MARKER also serves
 * as the "already processed" guard (see the check in api/webhook.ts), so this line
 * is always present — even for a degenerate recording with no weather.
 */
function buildFinisher(hasWeather: boolean, usedAi: boolean): string {
  const credits: string[] = [];
  if (usedAi) credits.push('Automaattinen yhteenveto');
  if (hasWeather) credits.push('Säätiedot: Ilmatieteen laitos');
  return credits.length
    ? `${MARKER} ${credits.join(' / ')}`
    : `${MARKER} Automaattinen merkintä`;
}

/**
 * Fetch the last few runs before `current` and pull the ⚙️ summary out of each
 * description. Best-effort per run; runs without a summary are skipped.
 */
async function fetchPreviousSummaries(
  current: StravaActivity,
  recent: StravaActivity[],
  accessToken: string,
  onWarn: (message: string, error: unknown) => void,
): Promise<PreviousSummary[]> {
  const currentMs = Date.parse(current.start_date ?? '');
  const earlier = recent
    .filter(
      (a) =>
        a.id !== current.id &&
        isRunSport(a.sport_type ?? a.type) &&
        Date.parse(a.start_date ?? '') < currentMs,
    )
    .sort(
      (a, b) => Date.parse(b.start_date ?? '') - Date.parse(a.start_date ?? ''),
    )
    .slice(0, PREVIOUS_SUMMARIES);

  const details = await Promise.all(
    earlier.map((a) =>
      getActivity(a.id, accessToken).catch((err: unknown) => {
        onWarn(`Could not fetch previous activity ${a.id}`, err);
        return null;
      }),
    ),
  );

  const out: PreviousSummary[] = [];
  for (const d of details) {
    if (!d) continue;
    const text = extractSummaryBody(d.description);
    if (!text) continue;
    const daysAgo = Math.round(
      (currentMs - Date.parse(d.start_date ?? '')) / 86_400_000,
    );
    out.push({ days_ago: daysAgo, text });
  }
  return out;
}

/**
 * Split a description into the athlete's own paragraphs and our block. The
 * block is `[weather line?] [body] [⚙️ finisher]`, always at the end. On a
 * fresh `create` there is no block; preview/retry of an old activity has one.
 */
function splitDescription(description: string | null | undefined): {
  note: string[];
  weather: string | null;
  body: string | null;
} {
  const paragraphs = (description ?? '')
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);
  const markerIdx = paragraphs.findIndex((p) => p.startsWith(MARKER));
  if (markerIdx < 0) return { note: paragraphs, weather: null, body: null };

  const body = markerIdx >= 1 ? (paragraphs[markerIdx - 1] ?? null) : null;
  const weatherIdx = markerIdx - 2;
  const weather =
    weatherIdx >= 0 && isWeatherLine(paragraphs[weatherIdx] ?? '')
      ? (paragraphs[weatherIdx] ?? null)
      : null;
  const noteEnd = weather != null ? weatherIdx : Math.max(markerIdx - 1, 0);
  return { note: paragraphs.slice(0, noteEnd), weather, body };
}

/** The one-row weather line always carries a temperature in °C. */
function isWeatherLine(paragraph: string): boolean {
  return paragraph.includes('°C') && !paragraph.includes('\n');
}

/** The AI analysis paragraph of a previously summarized description, or null. */
export function extractSummaryBody(
  description: string | null | undefined,
): string | null {
  const { body } = splitDescription(description);
  return body;
}

/** What the athlete wrote themselves (never our block), or undefined. */
export function athleteNote(
  description: string | null | undefined,
): string | undefined {
  const { note } = splitDescription(description);
  const text = note.join('\n\n').trim();
  return text ? text : undefined;
}

/**
 * Reduce streams to derived metrics without letting a bug in the pure math
 * (untrusted, possibly odd-shaped arrays) take the whole summary down — a
 * failure just means the pacing block ships without stream-based fields.
 */
function safeAnalyzeStreams(
  streams: StravaStreamSet | null,
  activity: StravaActivity,
  onWarn: (message: string, error: unknown) => void,
): StreamMetrics | null {
  if (!streams) return null;
  try {
    return analyzeStreams(streams, activity);
  } catch (err) {
    onWarn('Stream analysis failed', err);
    return null;
  }
}

/**
 * The runner's date of birth as a Date, from RUNNER_DOB (ISO YYYY-MM-DD) or the
 * default. Falls back to the default if the env value can't be parsed.
 */
function resolveRunnerDob(): Date {
  const raw = process.env.RUNNER_DOB || DEFAULT_RUNNER_DOB;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return new Date(DEFAULT_RUNNER_DOB);
  return parsed;
}
