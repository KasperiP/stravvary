// Shared summary orchestration for api/webhook.ts and scripts/preview.ts:
// gathering everything the model needs from Strava and composing the final
// description block. The Claude call itself stays with the callers (preview
// captures the payload between gather and generate). No Telegram, no fs.

import {
  buildTrainingContext,
  findSameRouteRuns,
  type TrainingContext,
} from './context.js';
import type { PreviousSummary, SummaryExtras } from './claude.js';
import { compareSameRoute } from './route.js';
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
// 28-day baseline need ~5 weeks; the longer tail feeds the milestone and
// same-route facts. A year plus a month, so that the whole of this calendar
// month last year is always covered.
const CONTEXT_WINDOW_DAYS = 400;

// How many earlier runs' summaries the model sees, so it can avoid repeating
// their angle/phrasing and refer back to them. Each costs one Strava call.
const PREVIOUS_SUMMARIES = 3;

export const MARKER = '⚙️'; // marks activities we already summarized, so we never double-process

// The runner's date of birth (ISO YYYY-MM-DD), used to derive an age-based max-HR
// estimate for training-zone classification. Override with the RUNNER_DOB env var.
const DEFAULT_RUNNER_DOB = '2002-01-30';

/** Everything generateSummary/buildAnalysisPayload need, plus caller diagnostics. */
interface SummaryInputs {
  context: TrainingContext;
  extras: SummaryExtras;
  /** How many recent activities informed the context (for progress logging). */
  recentCount: number;
  /** Whether raw streams existed (streamMetrics can still be null). */
  hasStreams: boolean;
}

interface GatherOptions {
  now?: Date;
  /** Weather fetched by the caller (it's needed before the degenerate check). */
  weather?: WeatherSummary | null;
  /** Called once per failed best-effort fetch; default is to stay silent. */
  onWarn?: (message: string, error: unknown) => void;
}

/**
 * Pull recent-training context (name + a bit over a year of activities), this run's HR time-in-zone,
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
  // Anchored to the run, not to now, so replaying an old one sees a full window.
  const startMs = Date.parse(activity.start_date ?? '') || now.getTime();
  const after = Math.floor(startMs / 1000) - CONTEXT_WINDOW_DAYS * 86_400;

  // The last same-route run is often also one of the previous few: fetch once.
  const details = new Map<number, Promise<StravaActivity | null>>();
  const fetchDetail = (id: number): Promise<StravaActivity | null> => {
    let detail = details.get(id);
    if (!detail) {
      detail = getActivity(id, accessToken).catch((err: unknown) => {
        onWarn(`Could not fetch previous activity ${id}`, err);
        return null;
      });
      details.set(id, detail);
    }
    return detail;
  };

  const recentPromise = listAthleteActivities(accessToken, { after }).catch(
    (err: unknown) => {
      onWarn('Could not fetch recent activities', err);
      return [] as StravaActivity[];
    },
  );
  // Earlier runs' details depend on the list, but run alongside the other
  // fetches rather than after all of them.
  const previousPromise = recentPromise.then((recent) =>
    fetchPreviousSummaries(activity, recent, fetchDetail),
  );
  const sameRoutePromise = recentPromise.then((recent) => {
    const last = findSameRouteRuns(activity, recent)[0];
    return last ? fetchDetail(last.id) : null;
  });

  const [
    athlete,
    recent,
    zones,
    athleteHrZones,
    streams,
    previousSummaries,
    lastSameRoute,
  ] = await Promise.all([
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
    sameRoutePromise,
  ]);

  const context = buildTrainingContext(
    activity,
    recent,
    now,
    resolveRunnerDob(),
    CONTEXT_WINDOW_DAYS,
  );
  if (context.same_route && lastSameRoute)
    Object.assign(
      context.same_route,
      compareSameRoute(activity, lastSameRoute, options.weather ?? null),
    );

  return {
    context,
    extras: {
      athleteFirstName: athlete?.firstname,
      timeInZones: zones,
      athleteHrZones,
      weather: options.weather ?? null,
      streamMetrics: safeAnalyzeStreams(streams, activity, onWarn),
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
  fetchDetail: (id: number) => Promise<StravaActivity | null>,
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

  const details = await Promise.all(earlier.map((a) => fetchDetail(a.id)));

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
 * Pull the analysis paragraph out of a description we summarized earlier. Our
 * block is `[weather line?] [body] [⚙️ finisher]`, always at the end, after
 * whatever the athlete has written above it since.
 */
function splitDescription(
  description: string | null | undefined,
): string | null {
  const paragraphs = (description ?? '')
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);
  const markerIdx = paragraphs.findIndex((p) => p.startsWith(MARKER));
  if (markerIdx < 1) return null;
  const body = paragraphs[markerIdx - 1] ?? null;
  return body != null && !isWeatherLine(body) ? body : null;
}

/** The one-row weather line always carries a temperature in °C. */
function isWeatherLine(paragraph: string): boolean {
  return paragraph.includes('°C') && !paragraph.includes('\n');
}

/** The AI analysis paragraph of a previously summarized description, or null. */
export function extractSummaryBody(
  description: string | null | undefined,
): string | null {
  return splitDescription(description);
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
