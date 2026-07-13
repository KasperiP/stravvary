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

import {
    buildAnalysisPayload,
    degenerateActivityNote,
    generateSummary,
} from "../lib/openai.js"
import { getAccessToken, getActivity, isRunSport } from "../lib/strava.js"
import { composeSummaryBlock, gatherSummaryInputs } from "../lib/summary.js"
import { getRunWeather } from "../lib/weather.js"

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
        const inputs = await gatherSummaryInputs(
            activityId,
            activity,
            accessToken,
            {
                weather,
                onWarn: (msg, err) => console.warn(`${msg}:`, err),
            },
        )
        console.log(
            `Context: ${inputs.recentCount} recent activities, ` +
                `zones ${inputs.extras.timeInZones ? "yes" : "no"}, ` +
                `athlete zones ${inputs.extras.athleteHrZones ? "yes" : "no"}, ` +
                `streams ${inputs.hasStreams ? "yes" : "no"}, weather ${weather ? "yes" : "no"}`,
        )

        payload = buildAnalysisPayload(activity, inputs.context, inputs.extras)
        body = await generateSummary(activity, inputs.context, inputs.extras)
        usedAi = true
    }

    const summaryBlock = composeSummaryBlock(weather, body, usedAi)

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

main().catch((err: unknown) => {
    console.error(err)
    process.exit(1)
})
