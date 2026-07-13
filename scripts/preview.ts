// Dry-run the summary pipeline against a real Strava activity and save the
// result to a file — the production path minus every write: nothing is PUT to
// Strava, no Telegram message is sent, and the already-summarized marker check
// is skipped so old activities can be replayed freely.
//
// Usage:
//   pnpm preview 19291432797
//   pnpm preview https://www.strava.com/activities/19291432797
//
// Credentials come from .env (STRAVA_* + OPENAI_API_KEY); OPENAI_MODEL /
// OPENAI_REASONING_EFFORT override the model as usual. Output:
//   previews/<id>.txt          — the description block exactly as production
//                                would append it
//   previews/<id>.payload.json — the JSON payload the model actually saw

import { mkdirSync, writeFileSync } from "node:fs"

import { buildTrainingContext } from "../lib/context.js"
import {
    buildAnalysisPayload,
    degenerateActivityNote,
    generateSummary,
    type SummaryExtras,
} from "../lib/openai.js"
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
} from "../lib/strava.js"
import { analyzeStreams } from "../lib/streams.js"
import { formatWeatherLine, getRunWeather } from "../lib/weather.js"

// Mirrors of api/webhook.ts orchestration constants — keep in sync.
const CONTEXT_WINDOW_DAYS = 35
const MARKER = "⚙️"
const DEFAULT_RUNNER_DOB = "2002-01-30"

async function main(): Promise<void> {
    const arg = process.argv[2]
    const id = arg?.match(/(\d{6,})/)?.[1]
    if (!id) {
        console.error(
            "Usage: pnpm preview <activity id or https://www.strava.com/activities/...>",
        )
        process.exit(1)
    }
    const activityId = Number(id)

    try {
        process.loadEnvFile(".env")
    } catch {
        // No .env — fine as long as the vars are already in the environment.
    }

    const startedAt = Date.now()
    const accessToken = await getAccessToken()
    const activity = await getActivity(activityId, accessToken)
    console.log(
        `Fetched "${activity.name}" (${activity.sport_type ?? activity.type}, ` +
            `${((activity.distance ?? 0) / 1000).toFixed(2)} km, ${activity.start_date_local})`,
    )

    const sport = activity.sport_type ?? activity.type
    if (!isRunSport(sport)) {
        console.error(
            `Activity is ${sport ?? "unknown"}, not a run — production would skip it.`,
        )
        process.exit(1)
    }

    const weather = await getRunWeather(activity).catch((err: unknown) => {
        console.warn("Could not fetch weather (normal for past runs):", err)
        return null
    })

    const degenerate = degenerateActivityNote(activity)
    let body: string
    let usedAi = false
    let payload: Record<string, unknown> | null = null
    if (degenerate != null) {
        body = degenerate
    } else {
        const now = new Date()
        const after =
            Math.floor(now.getTime() / 1000) - CONTEXT_WINDOW_DAYS * 86_400
        const [athlete, recent, zones, athleteHrZones, streams] =
            await Promise.all([
                getAthlete(accessToken).catch(() => null),
                listAthleteActivities(accessToken, { after }).catch(
                    () => [] as StravaActivity[],
                ),
                getActivityZones(activityId, accessToken).catch(() => null),
                getAthleteZones(accessToken).catch(() => null),
                getActivityStreams(activityId, accessToken).catch(() => null),
            ])
        console.log(
            `Context: ${recent.length} recent activities, ` +
                `zones ${zones ? "yes" : "no"}, athlete zones ${athleteHrZones ? "yes" : "no"}, ` +
                `streams ${streams ? "yes" : "no"}, weather ${weather ? "yes" : "no"}`,
        )

        const context = buildTrainingContext(
            activity,
            recent,
            now,
            resolveRunnerDob(),
        )
        const extras: SummaryExtras = {
            athleteFirstName: athlete?.firstname,
            timeInZones: zones,
            athleteHrZones,
            weather,
            streamMetrics: streams ? analyzeStreams(streams, activity) : null,
        }
        payload = buildAnalysisPayload(activity, context, extras)
        body = await generateSummary(activity, context, extras)
        usedAi = true
    }

    // Compose the block exactly like api/webhook.ts does (keep in sync).
    const parts: string[] = []
    if (weather) parts.push(formatWeatherLine(weather))
    parts.push(body)
    parts.push(buildFinisher(Boolean(weather), usedAi))
    const summaryBlock = parts.join("\n\n")

    mkdirSync("previews", { recursive: true })
    const txtPath = `previews/${activityId}.txt`
    writeFileSync(txtPath, `${summaryBlock}\n`)
    if (payload) {
        writeFileSync(
            `previews/${activityId}.payload.json`,
            `${JSON.stringify(payload, null, 2)}\n`,
        )
    }

    const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1)
    console.log(`\n--- ${txtPath} (${elapsed}s, nothing written to Strava) ---\n`)
    console.log(summaryBlock)
}

/** Mirror of buildFinisher in api/webhook.ts — keep in sync. */
function buildFinisher(hasWeather: boolean, usedAi: boolean): string {
    const credits: string[] = []
    if (usedAi) credits.push("Automaattinen yhteenveto")
    if (hasWeather) credits.push("Säätiedot: Ilmatieteen laitos")
    return credits.length
        ? `${MARKER} ${credits.join(" / ")}`
        : `${MARKER} Automaattinen merkintä`
}

/** Mirror of resolveRunnerDob in api/webhook.ts — keep in sync. */
function resolveRunnerDob(): Date {
    const raw = process.env.RUNNER_DOB || DEFAULT_RUNNER_DOB
    const parsed = new Date(raw)
    if (Number.isNaN(parsed.getTime())) return new Date(DEFAULT_RUNNER_DOB)
    return parsed
}

main().catch((err: unknown) => {
    console.error(err)
    process.exit(1)
})
