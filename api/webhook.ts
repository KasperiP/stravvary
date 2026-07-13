import { waitUntil } from "@vercel/functions"
import type { VercelRequest, VercelResponse } from "@vercel/node"
import { buildTrainingContext } from "../lib/context.js"
import { degenerateActivityNote, generateSummary } from "../lib/openai.js"
import {
    getAccessToken,
    getActivity,
    getActivityStreams,
    getActivityZones,
    getAthlete,
    getAthleteZones,
    isRunSport,
    listAthleteActivities,
    type StravaActivity,
    StravaAuthError,
    type StravaStreamSet,
    updateActivityDescription,
} from "../lib/strava.js"
import { analyzeStreams, type StreamMetrics } from "../lib/streams.js"
import { notifyProcessingFailed, notifySummaryAdded } from "../lib/telegram.js"
import { formatWeatherLine, getRunWeather } from "../lib/weather.js"

// History to fetch for the training context: a full calendar month (≤31 days)
// plus the rolling 28-day baseline, with slack for timezone skew.
const CONTEXT_WINDOW_DAYS = 35

const MARKER = "⚙️" // marks activities we already summarized, so we never double-process

// The runner's date of birth (ISO YYYY-MM-DD), used to derive an age-based max-HR
// estimate for training-zone classification. Override with the RUNNER_DOB env var.
const DEFAULT_RUNNER_DOB = "2002-01-30"

interface StravaWebhookEvent {
    object_type?: string
    aspect_type?: string
    object_id?: number
    owner_id?: number
}

export default async function handler(
    req: VercelRequest,
    res: VercelResponse,
): Promise<void> {
    // --- 1. Subscription validation handshake (Strava sends a GET once) ---
    if (req.method === "GET") {
        const mode = req.query["hub.mode"]
        const token = req.query["hub.verify_token"]
        const challenge = req.query["hub.challenge"]

        if (mode === "subscribe" && token === process.env.STRAVA_VERIFY_TOKEN) {
            res.status(200).json({ "hub.challenge": challenge })
            return
        }
        res.status(403).json({ error: "verify token mismatch" })
        return
    }

    // --- 2. Webhook events (POST) ---
    if (req.method === "POST") {
        const event = parseEvent(req.body)

        // Only handle newly created activities.
        // IMPORTANT: ignoring "update" events prevents an infinite loop, because
        // writing the description back to Strava triggers another webhook event.
        const shouldProcess =
            event?.object_type === "activity" &&
            event?.aspect_type === "create" &&
            typeof event.object_id === "number" &&
            ownedByConfiguredAthlete(event)

        // Ack immediately (Strava requires a 2xx within 2 seconds), then keep
        // working in the background via waitUntil.
        res.status(200).json({ received: true })

        if (shouldProcess) {
            const activityId = event.object_id as number
            const startedAt = Date.now()
            waitUntil(
                processActivity(activityId, startedAt).catch(
                    async (err: unknown) => {
                        const isAuthError = err instanceof StravaAuthError
                        if (isAuthError) {
                            console.error(
                                `[webhook] Auth is broken — activity ${activityId} skipped. ` +
                                    `Re-authorize at /api/auth. ${err.message}`,
                            )
                        } else {
                            console.error(
                                `[webhook] Failed to process activity ${activityId}`,
                                err,
                            )
                        }
                        await notifyProcessingFailed({
                            activityId,
                            error: err,
                            isAuthError,
                            elapsedMs: Date.now() - startedAt,
                        })
                    },
                ),
            )
        }
        return
    }

    res.status(405).json({ error: "method not allowed" })
}

// ---------------------------------------------------------------------------

async function processActivity(
    activityId: number,
    startedAt: number,
): Promise<void> {
    const accessToken = await getAccessToken()
    const activity = await getActivity(activityId, accessToken)

    // Skip if we already added a summary (belt-and-suspenders with the create-only filter).
    if (activity.description?.includes(MARKER)) return

    // This app analyzes running only — skip rides, swims, etc. entirely (no write).
    const sport = activity.sport_type ?? activity.type
    if (!isRunSport(sport)) {
        console.log(
            `[webhook] Activity ${activityId} is ${sport ?? "unknown"}, not a run — skipping`,
        )
        return
    }

    // Weather for the run's location/time (Finland only). Best-effort — never let
    // a weather hiccup block the summary. Fetched here so it's available on both
    // the normal and the degenerate-recording paths.
    const weather = await getRunWeather(activity).catch((err: unknown) => {
        console.warn("[webhook] Could not fetch weather", err)
        return null
    })

    // Broken/test recordings (near-zero distance and duration) get an honest note
    // instead of a fabricated analysis — and we skip the context + OpenAI calls.
    const degenerate = degenerateActivityNote(activity)
    let body: string
    let usedAi = false
    if (degenerate != null) {
        body = degenerate
    } else {
        // Pull recent-training context (name + last ~5 weeks, covering the
        // calendar week/month to date and a rolling 28-day baseline), this
        // run's HR time-in-zone, the athlete's configured zone boundaries and
        // the raw streams so the summary can reason about patterns and
        // intensity, not just this one workout. All best-effort: if any call
        // fails we still generate a summary from whatever we have.
        const now = new Date()
        const after =
            Math.floor(now.getTime() / 1000) - CONTEXT_WINDOW_DAYS * 86_400
        const [athlete, recent, zones, athleteHrZones, streams] =
            await Promise.all([
                getAthlete(accessToken).catch((err: unknown) => {
                    console.warn(
                        "[webhook] Could not fetch athlete profile",
                        err,
                    )
                    return null
                }),
                listAthleteActivities(accessToken, { after }).catch(
                    (err: unknown) => {
                        console.warn(
                            "[webhook] Could not fetch recent activities",
                            err,
                        )
                        return [] as StravaActivity[]
                    },
                ),
                getActivityZones(activityId, accessToken).catch(
                    (err: unknown) => {
                        console.warn("[webhook] Could not fetch HR zones", err)
                        return null
                    },
                ),
                getAthleteZones(accessToken).catch((err: unknown) => {
                    console.warn("[webhook] Could not fetch athlete zones", err)
                    return null
                }),
                getActivityStreams(activityId, accessToken).catch(
                    (err: unknown) => {
                        console.warn("[webhook] Could not fetch streams", err)
                        return null
                    },
                ),
            ])

        const context = buildTrainingContext(
            activity,
            recent,
            now,
            resolveRunnerDob(),
        )
        body = await generateSummary(activity, context, {
            athleteFirstName: athlete?.firstname,
            timeInZones: zones,
            athleteHrZones,
            weather,
            streamMetrics: safeAnalyzeStreams(streams, activity),
        })
        usedAi = true
    }

    // Compose the block: one-row weather (optional), the AI analysis (no title),
    // then a credits/marker finisher — blank line between each. If the athlete
    // already wrote a description, keep it and put the robot block below it.
    const parts: string[] = []
    if (weather) parts.push(formatWeatherLine(weather))
    parts.push(body)
    parts.push(buildFinisher(Boolean(weather), usedAi))
    const summaryBlock = parts.join("\n\n")

    const newDescription = activity.description
        ? `${activity.description}\n\n${summaryBlock}`
        : summaryBlock

    await updateActivityDescription(activityId, newDescription, accessToken)
    console.log(`[webhook] Added AI summary to activity ${activityId}`)

    // Forward the summary to Telegram with the total processing time. Best-effort
    // and self-contained: notifySummaryAdded never throws, so a Telegram hiccup
    // can't turn a successful write into a spurious failure notification.
    await notifySummaryAdded({
        activityId,
        activityName: activity.name,
        summary: summaryBlock,
        elapsedMs: Date.now() - startedAt,
    })
}

/**
 * Credits + robot-marker line that closes every summary. The ⚙️ MARKER also serves
 * as the "already processed" guard (see the check in processActivity), so this line
 * is always present — even for a degenerate recording with no weather.
 */
function buildFinisher(hasWeather: boolean, usedAi: boolean): string {
    const credits: string[] = []
    if (usedAi) credits.push("Automaattinen yhteenveto")
    if (hasWeather) credits.push("Säätiedot: Ilmatieteen laitos")
    return credits.length
        ? `${MARKER} ${credits.join(" / ")}`
        : `${MARKER} Automaattinen merkintä`
}

/**
 * Reduce streams to derived metrics without letting a bug in the pure math
 * (untrusted, possibly odd-shaped arrays) take the whole summary down — a
 * failure just means the pacing block ships without stream-based fields.
 */
function safeAnalyzeStreams(
    streams: StravaStreamSet | null,
    activity: StravaActivity,
): StreamMetrics | null {
    if (!streams) return null
    try {
        return analyzeStreams(streams, activity)
    } catch (err) {
        console.warn("[webhook] Stream analysis failed", err)
        return null
    }
}

/**
 * The runner's date of birth as a Date, from RUNNER_DOB (ISO YYYY-MM-DD) or the
 * default. Falls back to the default if the env value can't be parsed.
 */
function resolveRunnerDob(): Date {
    const raw = process.env.RUNNER_DOB || DEFAULT_RUNNER_DOB
    const parsed = new Date(raw)
    if (Number.isNaN(parsed.getTime())) return new Date(DEFAULT_RUNNER_DOB)
    return parsed
}

/** Vercel usually parses JSON bodies for us, but be defensive about strings. */
function parseEvent(body: unknown): StravaWebhookEvent | null {
    if (body && typeof body === "object") return body as StravaWebhookEvent
    if (typeof body === "string") {
        try {
            return JSON.parse(body) as StravaWebhookEvent
        } catch {
            return null
        }
    }
    return null
}

/**
 * One Strava app subscription receives events for every athlete who authorized
 * it. For a personal app, optionally pin to a single athlete via STRAVA_ATHLETE_ID;
 * if it's unset we accept everything (original behavior).
 */
function ownedByConfiguredAthlete(event: StravaWebhookEvent): boolean {
    const configured = process.env.STRAVA_ATHLETE_ID
    if (!configured) return true
    return String(event.owner_id) === configured
}
