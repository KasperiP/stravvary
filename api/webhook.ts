import { waitUntil } from "@vercel/functions"
import type { VercelRequest, VercelResponse } from "@vercel/node"
import { degenerateActivityNote, generateSummary } from "../lib/openai.js"
import {
    getAccessToken,
    getActivity,
    isRunSport,
    StravaAuthError,
    updateActivityDescription,
} from "../lib/strava.js"
import {
    composeSummaryBlock,
    gatherSummaryInputs,
    MARKER,
} from "../lib/summary.js"
import { notifyProcessingFailed, notifySummaryAdded } from "../lib/telegram.js"
import { getRunWeather } from "../lib/weather.js"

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
        const { context, extras } = await gatherSummaryInputs(
            activityId,
            activity,
            accessToken,
            {
                weather,
                onWarn: (msg, err) => console.warn(`[webhook] ${msg}`, err),
            },
        )
        body = await generateSummary(activity, context, extras)
        usedAi = true
    }

    // If the athlete already wrote a description, keep it and put the robot
    // block below it.
    const summaryBlock = composeSummaryBlock(weather, body, usedAi)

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
