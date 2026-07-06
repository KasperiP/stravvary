// AI summary generation via the OpenAI Chat Completions API.
//
// Produces a short, analytical Finnish coaching note for the activity, informed
// by the athlete's recent training context (see lib/context.ts).

import type { TrainingContext } from "./context.js"
import { fetchWithRetry } from "./http.js"
import type { StravaActivity } from "./strava.js"

const DEFAULT_MODEL = "gpt-4o"

/** Sports where pace (min/km) is the natural metric rather than km/h. */
const FOOT_SPORTS = new Set(["Run", "TrailRun", "VirtualRun", "Walk", "Hike"])

const SYSTEM_PROMPT = `Olet kokenut ja analyyttinen kestävyysurheilun valmentaja, joka kirjoittaa lyhyitä harjoitusanalyyseja suomeksi Strava-kuvaukseen.

Sävy: asiantunteva, ammattimainen ja rakentava — kuin oikea valmentaja, joka tuntee urheilijan taustan. Älä liioittele tai hehkuta. Ei hymiöitä, emojeita, hashtageja eikä otsikoita.

Ohjeet:
- Viittaa urheilijaan etunimellä ja taivuta se luonnolliseen suomen kieleen (esim. Kasperi → "Kasperin vauhti", "Kasperille"). Jos etunimeä ei ole annettu, kirjoita neutraalisti ilman nimeä.
- Tulkitse annetut numerot kuin valmentaja: kommentoi vauhtia, sykettä, matkaa, nousua ja kuormitusta suhteessa urheilijan viime aikojen harjoituksiin (7 ja 28 vuorokauden konteksti). Kerro esimerkiksi oliko tämä normaalia, kovempaa vai kevyempää vauhtia kuin tavallisesti.
- Kiinnitä huomiota harjoittelun tasapainoon. Jos kovia tai korkean sykkeen harjoituksia on viikon sisällä paljon, huomauta rakentavasti palautumisesta ja polarisaatiosta (kovat kovaa, kevyet kevyesti). Jos kuormitus on maltillista tai nousussa hallitusti, kannusta.
- Käytä vain annettuja tietoja. Älä keksi lukuja. Jos jokin tieto puuttuu, jätä se mainitsematta.
- Pituus: 3–6 tiivistä lausetta. Palauta pelkkä analyysiteksti, ei mitään muuta.`

const USER_INSTRUCTION =
    "Analysoi seuraava harjoitus urheilijan viimeaikaisen harjoittelun valossa ja " +
    "kirjoita Strava-kuvaukseen sopiva suomenkielinen analyysi. Tiedot (JSON):"

interface ChatCompletion {
    choices?: Array<{ message?: { content?: string } }>
}

/** Compact, non-null stat block for the activity being summarized. */
function activityStats(activity: StravaActivity): Record<string, unknown> {
    const sport = activity.sport_type ?? activity.type
    const stats: Record<string, unknown> = {
        name: activity.name,
        type: sport,
        distance_km: activity.distance
            ? (activity.distance / 1000).toFixed(2)
            : null,
        moving_time_min: activity.moving_time
            ? Math.round(activity.moving_time / 60)
            : null,
        elevation_gain_m: activity.total_elevation_gain ?? null,
        average_speed_kmh: activity.average_speed
            ? (activity.average_speed * 3.6).toFixed(1)
            : null,
        pace_min_per_km: isFootSport(sport)
            ? paceMinPerKm(activity.average_speed)
            : null,
        average_heartrate: activity.average_heartrate ?? null,
        max_heartrate: activity.max_heartrate ?? null,
        average_watts: activity.average_watts ?? null,
        suffer_score: activity.suffer_score ?? null,
        start_date_local: activity.start_date_local ?? null,
    }
    // Drop nulls so the prompt stays tight.
    return Object.fromEntries(
        Object.entries(stats).filter(([, v]) => v != null),
    )
}

export async function generateSummary(
    activity: StravaActivity,
    context: TrainingContext,
    athleteFirstName?: string,
): Promise<string> {
    const apiKey = process.env.OPENAI_API_KEY
    if (!apiKey)
        throw new Error("Missing required environment variable: OPENAI_API_KEY")

    const payload = {
        athlete_first_name: athleteFirstName ?? null,
        current_activity: activityStats(activity),
        training_context: context,
    }

    const resp = await fetchWithRetry(
        "https://api.openai.com/v1/chat/completions",
        {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify({
                model: process.env.OPENAI_MODEL || DEFAULT_MODEL,
                // gpt-4o accepts max_tokens + temperature. NOTE: gpt-5-class
                // reasoning models want `max_completion_tokens` and reject a
                // custom temperature — adjust these two fields if you point
                // OPENAI_MODEL at one of those.
                max_tokens: 500,
                temperature: 0.7,
                messages: [
                    { role: "system", content: SYSTEM_PROMPT },
                    {
                        role: "user",
                        content: `${USER_INSTRUCTION}\n\n${JSON.stringify(payload, null, 2)}`,
                    },
                ],
            }),
        },
        // Generation can take a few seconds; give it room and retry overloads.
        { timeoutMs: 30_000, retries: 2 },
    )

    if (!resp.ok) {
        throw new Error(
            `OpenAI API failed: ${resp.status} ${await resp.text()}`,
        )
    }

    const data = (await resp.json()) as ChatCompletion
    const text = data.choices?.[0]?.message?.content?.trim() ?? ""

    if (!text) throw new Error("OpenAI returned an empty summary")
    return text
}

// --- helpers ---------------------------------------------------------------

function isFootSport(sport?: string): boolean {
    return sport != null && FOOT_SPORTS.has(sport)
}

/** Format m/s as a "M:SS" pace per kilometre. */
function paceMinPerKm(speed?: number): string | null {
    if (!speed || speed <= 0) return null
    const secPerKm = 1000 / speed
    let min = Math.floor(secPerKm / 60)
    let sec = Math.round(secPerKm % 60)
    if (sec === 60) {
        min += 1
        sec = 0
    }
    return `${min}:${String(sec).padStart(2, "0")}`
}
