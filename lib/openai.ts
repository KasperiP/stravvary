// AI summary generation via the OpenAI Chat Completions API.
//
// Produces a short, analytical Finnish coaching note for the activity, informed
// by the athlete's recent training context (see lib/context.ts).

import type { TrainingContext } from "./context.js"
import { fetchWithRetry } from "./http.js"
import type {
    HrZoneBucket,
    StravaActivity,
    StravaBestEffort,
    StravaLap,
    StravaSegmentEffort,
    StravaSplit,
} from "./strava.js"
import type { WeatherSummary } from "./weather.js"

// A reasoning-class model by default: it "thinks" before writing (sharper,
// better-grounded analysis). Override with OPENAI_MODEL (e.g. gpt-5.4-mini for
// a cheaper option, or gpt-4o for a classic chat model).
const DEFAULT_MODEL = "gpt-5.6-terra"

/** The model generateSummary will use (env override or the default). */
function resolveModel(): string {
    return process.env.OPENAI_MODEL || DEFAULT_MODEL
}

/** Reasoning depth for reasoning-class models: none|low|medium|high|xhigh. */
const DEFAULT_REASONING_EFFORT = "high"

/**
 * Upper bound on generated tokens for reasoning models. Hidden reasoning tokens
 * count against this, so keep it generous — a tight cap can be spent entirely on
 * reasoning and return empty visible text.
 */
const MAX_COMPLETION_TOKENS = 4000

/** Sports where pace (min/km) is the natural metric rather than km/h. */
const FOOT_SPORTS = new Set(["Run", "TrailRun", "VirtualRun", "Walk", "Hike"])

/** Sports we treat as "a run" — the only activities this app analyzes. */
const RUN_SPORTS = new Set(["Run", "TrailRun", "VirtualRun"])

/** True if the activity is a run (the app skips everything else). */
export function isRunSport(sport?: string): boolean {
    return sport != null && RUN_SPORTS.has(sport)
}

// Below both of these an activity has essentially no distance AND no duration —
// a broken/aborted/test recording, not something worth analyzing. Both must be
// tiny to trip the guard, so a legit 0 km / long-duration session (e.g. an
// indoor trainer ride) still takes the normal path.
const MIN_ANALYZABLE_DISTANCE_M = 300
const MIN_ANALYZABLE_MOVING_SECONDS = 120

const SYSTEM_PROMPT = `Olet kokenut kestävyysvalmentaja, joka kirjoittaa lyhyen, luontevan harjoitusanalyysin suomeksi Strava-kuvaukseen vaativalle juoksijalle. Kirjoita kuin valmentaja, joka tuntee urheilijan ja kommentoi juuri tätä lenkkiä — ei kuin raportti, joka käy läpi kaikki mittarit.

Sävy: asiantunteva, rauhallinen ja rakentava. Älä liioittele tai hehkuta. Ei hymiöitä, emojeita, hashtageja eikä otsikoita.

Periaate: valitse tästä harjoituksesta se pari asiaa, joka on aidosti kiinnostavaa tai poikkeavaa, ja kirjoita niistä. Kaikkea dataa ei tarvitse — eikä pidä — mainita. Hyvä analyysi jättää suurimman osan luvuista sanomatta ja nostaa esiin vain olennaisen.

Näin kirjoitat:
- Viittaa urheilijaan etunimellä ja taivuta se luontevasti suomeksi (esim. Kasperi → "Kasperin vauhti", "Kasperille"). Jos etunimeä ei ole, kirjoita neutraalisti ilman nimeä.
- Puno muutama olennainen luku lauseisiin luontevasti. Älä laita numeroa joka väitteeseen — pari tarkkaa lukua sanoo enemmän kuin kymmenen.
- Kerro juoksun luonne omin sanoin (rauhallinen peruslenkki, tempo, vetoja, intervalleja). Käytä tarvittaessa suomalaisia tehoaluetermejä PK1/PK2 (peruskestävyys), VK1/VK2 (vauhtikestävyys) ja MK (maksimikestävyys) kuvaamaan tehoa; suhteuta syke arvioon training_context.hr_max_reference (PK1 n. 65–75 %, PK2 75–82 %, VK1 82–88 %, VK2 88–92 %, MK 92–100 %). Käytä termejä luontevasti, älä luettele sykealueiden minuutteja alue alueelta.
- Kommentoi vauhdinjakoa vain, jos siinä on jotain kerrottavaa: kiihtyikö juoksu (negatiivinen splitti), hidastuiko se (positiivinen splitti) vai romahtiko vauhti jossain, ja liittyikö se sykkeeseen tai nousuun. Tasaisesta vauhdista riittää maininta yhdellä lauseella.
- Jos mukana on vetoja/intervalleja (useita lyhyempiä kierroksia), tulkitse niiden toteutus: pysyikö vauhti ja syke tasaisena veto vedolta ja kevenikö loppua kohti. Yhtä koko lenkin mittaista kierrosta ei tarvitse käsitellä.
- Nosta esiin hyvä osamatka-aika tai ennätys (best_efforts, pr_rank 1/2/3), jos sellainen syntyi.
- segment_highlights sisältää vain erityiset segmenttisuoritukset: pr_rank 1/2/3 on urheilijan oma top-3-aika segmentillä (1 = oma ennätys) ja kom_rank 1–10 sijoitus segmentin kaikkien aikojen tuloslistalla (1 = reittiennätys/KOM — harvinainen ja maininnan arvoinen saavutus). Mainitse segmentti nimeltä ja aika. at_min kertoo, monennella minuutilla lenkkiä segmentti alkoi, ja avg_hr/max_hr segmentin sykkeen — voit yhdistää nämä vauhdinjakoon tai sykepiikkiin (esim. koko lenkin maksimisyke segmentin kohdalla). Jos erityisiä segmenttejä on useita, poimi paras äläkä luettele kaikkia. Jos segment_highlights puuttuu, älä mainitse segmenttejä lainkaan — tavallinen segmentin läpäisy ei ole mainitsemisen arvoinen.
- Suhteuta lenkki viimeaikaiseen harjoitteluun sanallisesti: oliko tämä normaali, kovempi vai kevyempi kuin tavallisesti. Valitse yksi osuvin vertailu — älä lataa peräkkäin useaa prosenttilukua (vauhti, matka, aika) samaan tekstiin. Jos viikolla on paljon kovaa, huomauta rakentavasti palautumisesta; jos kuormitus nousee hallitusti, kannusta.
- training_context-kentät: week_to_date = kuluva kalenteriviikko maanantaista alkaen ja month_to_date = kuluva kalenterikuukausi — molemmat sisältävät tämän harjoituksen, joten luvut ovat todelliset "tämän viikon" ja "tämän kuun" kokonaismäärät. rolling_28d = liukuva 28 vuorokauden jakso ennen tätä harjoitusta (ei sisällä sitä) — käytä sitä kuormitustason ja vertailun pohjana, äläkä kutsu sitä kuukaudeksi. Kun puhut viikosta tai kuukaudesta, käytä week_to_date/month_to_date-lukuja.
- Mainitse sää (weather) vain, jos se selvästi vaikutti vauhtiin tai sykkeeseen — kova tuuli, kuumuus, pakkanen tai sade/liukkaus. Älä koskaan totea, että sää oli tavanomainen tai ettei se vaikuttanut; jätä se silloin kokonaan mainitsematta. Sama koskee muutakin dataa: älä kirjoita, että jokin (askeltiheys, syke, sykejakauma) oli normaali — jätä se silloin pois.

Vältä näitä:
- kaikkien kilometrisplittien tai jokaisen sykealueen minuuttien luettelointi
- useiden vertailuprosenttien latominen samaan lauseeseen
- toteamukset siitä, että jokin oli "tavanomainen", "normaali" tai "ei vaikuttanut"
- sama kaava joka analyysissa — anna rakenteen vaihdella sen mukaan, mikä lenkissä on kiinnostavaa

Käytä vain annettuja lukuja äläkä keksi mitään. Jos jokin tieto puuttuu, jätä se mainitsematta. Jos dataa on hyvin vähän tai se vaikuttaa epäuskottavalta (matka tai kesto lähes nolla), totea rehellisesti, ettei harjoituksesta ole juuri analysoitavaa.

Pituus: 3–5 sujuvaa lausetta yhtenäisenä tekstinä, vähän lukuja. Palauta pelkkä analyysiteksti, ei mitään muuta.`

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
        // Strava reports run cadence per leg; double it for full steps/min.
        cadence_spm:
            activity.average_cadence != null
                ? Math.round(activity.average_cadence * 2)
                : null,
        average_watts: activity.average_watts ?? null,
        calories: activity.calories ?? null,
        suffer_score: activity.suffer_score ?? null,
        start_date_local: activity.start_date_local ?? null,
        // Intra-activity detail — the real substance of a running analysis.
        splits: buildSplits(activity.splits_metric),
        laps: buildLaps(activity.laps),
        best_efforts: buildBestEfforts(activity.best_efforts),
        segment_highlights: buildSegmentHighlights(
            activity.segment_efforts,
            activity.start_date,
        ),
    }
    // Drop nulls (incl. empty split/lap/effort blocks) so the prompt stays tight.
    return dropNulls(stats)
}

/**
 * If the activity is a broken/test recording (near-zero distance AND near-zero
 * moving time), return a short honest Finnish note to use in place of an AI
 * analysis; otherwise null. Lets the caller skip the OpenAI call on junk and
 * avoid fabricating an analysis of data that isn't real.
 */
export function degenerateActivityNote(
    activity: StravaActivity,
): string | null {
    const dist = activity.distance ?? 0
    const time = activity.moving_time ?? 0
    if (
        dist >= MIN_ANALYZABLE_DISTANCE_M ||
        time >= MIN_ANALYZABLE_MOVING_SECONDS
    )
        return null
    const km = (dist / 1000).toFixed(1).replace(".", ",")
    const min = Math.round(time / 60)
    return (
        `Tämä tallenne näyttää keskeneräiseltä tai virheelliseltä ` +
        `(${km} km, ${min} min) — ei analysoitavaa harjoitusdataa.`
    )
}

/**
 * Assemble the JSON payload sent to the model: the athlete's name, this run's
 * stats (incl. per-km splits, laps, best efforts and segment highlights, and —
 * when available — HR time-in-zone), and the recent-training context. Pure; exported so the payload
 * can be inspected/tested without making an API call.
 */
export function buildAnalysisPayload(
    activity: StravaActivity,
    context: TrainingContext,
    athleteFirstName?: string,
    zones?: HrZoneBucket[] | null,
    weather?: WeatherSummary | null,
): Record<string, unknown> {
    const currentActivity = activityStats(activity)
    // Real time-in-HR-zone, when the /zones call succeeded (best-effort upstream).
    const zoneMinutes = buildZones(zones)
    if (zoneMinutes) currentActivity.heartrate_zones = zoneMinutes

    const payload: Record<string, unknown> = {
        athlete_first_name: athleteFirstName ?? null,
        current_activity: currentActivity,
        training_context: context,
    }
    // Conditions during the run (Finland only, best-effort upstream) so the coach
    // can attribute pace/HR to wind, heat, cold or rain when relevant.
    if (weather) payload.weather = weatherPayload(weather)
    return payload
}

/** Compact weather block for the prompt: the notable hour + run-window range. */
function weatherPayload(w: WeatherSummary): Record<string, unknown> {
    return {
        conditions: w.conditionFi,
        temperature_c: w.temperatureC,
        wind_ms: w.windMs,
        wind_gust_ms: w.windGustMs ?? null,
        humidity_pct: w.humidityPct,
        precipitation_mm: w.precipMm,
        run_window: {
            min_temp_c: w.window.minTempC,
            max_temp_c: w.window.maxTempC,
            max_wind_ms: w.window.maxWindMs,
            max_gust_ms: w.window.maxGustMs,
            total_precip_mm: w.window.totalPrecipMm,
            dominant_conditions: w.window.dominantConditionFi,
        },
    }
}

export async function generateSummary(
    activity: StravaActivity,
    context: TrainingContext,
    athleteFirstName?: string,
    zones?: HrZoneBucket[] | null,
    weather?: WeatherSummary | null,
): Promise<string> {
    const apiKey = process.env.OPENAI_API_KEY
    if (!apiKey)
        throw new Error("Missing required environment variable: OPENAI_API_KEY")

    const payload = buildAnalysisPayload(
        activity,
        context,
        athleteFirstName,
        zones,
        weather,
    )

    const model = resolveModel()
    const reasoning = isReasoningModel(model)

    const messages = [
        { role: "system", content: SYSTEM_PROMPT },
        {
            role: "user",
            content: `${USER_INSTRUCTION}\n\n${JSON.stringify(payload, null, 2)}`,
        },
    ]

    // Reasoning models (gpt-5+, o-series) and classic chat models take different
    // request shapes: reasoning models use `max_completion_tokens` + a
    // `reasoning_effort` and reject a custom `temperature`; gpt-4o-class models
    // use `max_tokens` + `temperature`.
    const requestBody: Record<string, unknown> = reasoning
        ? {
              model,
              messages,
              max_completion_tokens: MAX_COMPLETION_TOKENS,
              reasoning_effort:
                  process.env.OPENAI_REASONING_EFFORT ||
                  DEFAULT_REASONING_EFFORT,
          }
        : {
              model,
              messages,
              max_tokens: 500,
              temperature: 0.7,
          }

    const resp = await fetchWithRetry(
        "https://api.openai.com/v1/chat/completions",
        {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify(requestBody),
        },
        // Reasoning models think before answering, so allow more time; retry overloads.
        { timeoutMs: reasoning ? 60_000 : 30_000, retries: 2 },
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

/** OpenAI reasoning models (o-series, gpt-5+) need the reasoning request shape. */
function isReasoningModel(model: string): boolean {
    return /^(o\d|gpt-5)/i.test(model)
}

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

/** Format a duration in seconds as "M:SS" (or "H:MM:SS" past an hour). */
function secToClock(sec?: number): string | null {
    if (sec == null || sec <= 0) return null
    const s = Math.round(sec)
    const h = Math.floor(s / 3600)
    const m = Math.floor((s % 3600) / 60)
    const ss = String(s % 60).padStart(2, "0")
    if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${ss}`
    return `${m}:${ss}`
}

/** Per-km splits → compact `{ km, pace, hr, elev }`, or null when absent. */
function buildSplits(
    splits?: StravaSplit[],
): Array<Record<string, unknown>> | null {
    if (!splits || splits.length === 0) return null
    const out = splits.map((s) =>
        dropNulls({
            km: s.split,
            pace: paceMinPerKm(s.average_speed),
            hr:
                s.average_heartrate != null
                    ? Math.round(s.average_heartrate)
                    : null,
            elev:
                s.elevation_difference != null
                    ? Math.round(s.elevation_difference)
                    : null,
        }),
    )
    return out.length > 0 ? out : null
}

/**
 * Laps → compact `{ lap, dist_km, pace, hr, cadence }`, or null. Only surfaced
 * when there's more than one lap; a lone lap just mirrors the whole activity.
 */
function buildLaps(laps?: StravaLap[]): Array<Record<string, unknown>> | null {
    if (!laps || laps.length <= 1) return null
    const out = laps.map((l, i) =>
        dropNulls({
            lap: l.lap_index ?? i + 1,
            dist_km: l.distance != null ? (l.distance / 1000).toFixed(2) : null,
            pace: paceMinPerKm(l.average_speed),
            hr:
                l.average_heartrate != null
                    ? Math.round(l.average_heartrate)
                    : null,
            cadence:
                l.average_cadence != null
                    ? Math.round(l.average_cadence * 2)
                    : null,
        }),
    )
    return out.length > 0 ? out : null
}

/** Best efforts → compact `{ name, time, pr_rank }`, or null when absent. */
function buildBestEfforts(
    efforts?: StravaBestEffort[],
): Array<Record<string, unknown>> | null {
    if (!efforts || efforts.length === 0) return null
    const out = efforts
        .map((e) =>
            dropNulls({
                name: e.name ?? null,
                time: secToClock(e.elapsed_time),
                pr_rank: e.pr_rank ?? null,
            }),
        )
        .filter((e) => e.time != null)
    return out.length > 0 ? out : null
}

/**
 * Segment efforts → compact `{ name, dist_km, time, pr_rank, kom_rank, at_min,
 * avg_hr, max_hr }`, or null. Only special efforts are surfaced — a top-3
 * personal time (pr_rank) or a top-10 all-time leaderboard placing (kom_rank).
 * A run can cross a dozen segments, and an unremarkable traversal is exactly
 * that: the coach should never hear about it, so it never enters the payload.
 */
function buildSegmentHighlights(
    efforts?: StravaSegmentEffort[],
    activityStart?: string,
): Array<Record<string, unknown>> | null {
    if (!efforts || efforts.length === 0) return null
    const startMs = activityStart ? Date.parse(activityStart) : NaN
    const out = efforts
        .filter((e) => e.pr_rank != null || e.kom_rank != null)
        .map((e) =>
            dropNulls({
                name: e.name ?? null,
                dist_km:
                    e.distance != null ? (e.distance / 1000).toFixed(2) : null,
                time: secToClock(e.elapsed_time),
                pr_rank: e.pr_rank ?? null,
                kom_rank: e.kom_rank ?? null,
                at_min: minutesIntoRun(startMs, e.start_date),
                avg_hr:
                    e.average_heartrate != null
                        ? Math.round(e.average_heartrate)
                        : null,
                max_hr:
                    e.max_heartrate != null
                        ? Math.round(e.max_heartrate)
                        : null,
            }),
        )
        .filter((e) => e.time != null)
    return out.length > 0 ? out : null
}

/** Whole minutes from activity start to effort start, or null when unknown. */
function minutesIntoRun(
    activityStartMs: number,
    effortStart?: string,
): number | null {
    if (!Number.isFinite(activityStartMs) || !effortStart) return null
    const effortMs = Date.parse(effortStart)
    if (!Number.isFinite(effortMs) || effortMs < activityStartMs) return null
    return Math.round((effortMs - activityStartMs) / 60_000)
}

/** HR time-in-zone buckets → `{ zone, minutes }` for zones with any time. */
function buildZones(
    buckets?: HrZoneBucket[] | null,
): Array<Record<string, unknown>> | null {
    if (!buckets || buckets.length === 0) return null
    const out = buckets
        .map((b, i) => ({ zone: i + 1, minutes: round(b.time / 60, 1) }))
        .filter((z) => z.minutes > 0)
    return out.length > 0 ? out : null
}

/** Drop entries whose value is null/undefined so the JSON payload stays tight. */
function dropNulls(obj: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(Object.entries(obj).filter(([, v]) => v != null))
}

function round(n: number, decimals: number): number {
    const factor = 10 ** decimals
    return Math.round(n * factor) / factor
}
