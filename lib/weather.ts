// Weather for a run, from the Finnish Meteorological Institute (FMI) Open Data.
//
// We fetch the forecaster-edited weather forecast — which also serves recent past
// hours — at the run's coordinates, pick the most notable hour across the run's
// window, and render a compact one-row Finnish weather line. The same data is also
// fed to the OpenAI coach (see lib/openai.ts) so it can account for wind/heat/cold/rain.
//
// FMI Open Data needs no API key. WFS 2.0.0, XML response.
//   https://en.ilmatieteenlaitos.fi/open-data
//   stored query: fmi::forecast::edited::weather::scandinavia::point::simple

import { fetchWithRetry } from "./http.js"
import type { StravaActivity } from "./strava.js"

const WFS_BASE = "https://opendata.fmi.fi/wfs"
const STORED_QUERY =
    "fmi::forecast::edited::weather::scandinavia::point::simple"
const FMI_PARAMETERS =
    "Temperature,WindSpeedMS,WindGust,Humidity,Precipitation1h,smartsymbol"

// Finland bounding box (approx). Runs outside it get no weather — FMI covers
// Finland/Scandinavia, and this feature is intentionally scoped to Finland.
const FINLAND_BBOX = { minLat: 59.5, maxLat: 70.1, minLon: 19.0, maxLon: 31.6 }

// Cap the query span so a very long activity can't request an unbounded range.
const MAX_WINDOW_HOURS = 6

const HOUR_MS = 3_600_000

/** Run-span aggregates handed to the AI coach (not shown in the Sää section). */
export interface WeatherWindow {
    minTempC: number
    maxTempC: number
    maxWindMs: number
    maxGustMs: number | null
    totalPrecipMm: number
    dominantConditionFi: string
}

/** The chosen (most notable) hour plus run-window context. */
export interface WeatherSummary {
    city?: string
    time: string // ISO of the chosen hour
    temperatureC: number
    windMs: number
    windGustMs?: number
    humidityPct: number
    precipMm: number
    smartSymbol: number
    isNight: boolean
    conditionFi: string
    emoji: string
    window: WeatherWindow
}

/**
 * Fetch weather for a run and summarize the most notable hour, or null when it
 * doesn't apply (no coordinates, outside Finland, no start time) or FMI has no
 * data for the window. Best-effort: the caller treats null as "no weather".
 */
export async function getRunWeather(
    activity: StravaActivity,
): Promise<WeatherSummary | null> {
    const coord = activity.start_latlng
    if (!coord || coord.length < 2) return null
    const [lat, lon] = coord
    if (lat == null || lon == null || !inFinland(lat, lon)) return null

    const startIso = activity.start_date
    if (!startIso) return null
    const startMs = Date.parse(startIso)
    if (Number.isNaN(startMs)) return null

    const durationSec = activity.elapsed_time ?? activity.moving_time ?? 0
    const { starttime, endtime } = weatherWindow(startMs, durationSec)

    const url =
        `${WFS_BASE}?service=WFS&version=2.0.0&request=getFeature` +
        `&storedquery_id=${STORED_QUERY}` +
        `&latlon=${lat.toFixed(4)},${lon.toFixed(4)}` +
        `&parameters=${FMI_PARAMETERS}` +
        `&starttime=${starttime}&endtime=${endtime}&timestep=60`

    let resp: Response
    try {
        resp = await fetchWithRetry(url, {}, { timeoutMs: 8_000, retries: 2 })
    } catch (err) {
        console.warn("[weather] FMI request failed", err)
        return null
    }
    if (!resp.ok) {
        console.warn(`[weather] FMI returned ${resp.status}`)
        return null
    }

    const hours = parseHours(await resp.text())
    if (hours.length === 0) return null

    const chosen = mostNotable(hours)
    if (chosen == null) return null

    return toSummary(chosen, hours, cityLabel(activity))
}

/**
 * Render the one-row weather line: emoji, temp, condition, wind, humidity,
 * precip. The 💨/💧/precip emojis act as field dividers, so fields are joined by a
 * plain space; only the temp↔condition pair (no emoji between them) gets a comma.
 */
export function formatWeatherLine(w: WeatherSummary): string {
    const parts: string[] = []
    parts.push(`${tempFi(w.temperatureC)}, ${w.conditionFi}`)
    parts.push(`💨 ${w.windMs} m/s`)
    parts.push(`💧 ${w.humidityPct} %`)
    parts.push(precipLine(w.smartSymbol, w.precipMm, w.temperatureC))
    return `${w.emoji} ${parts.join(" ")}`
}

// --- FMI fetch/parse -------------------------------------------------------

interface HourRecord {
    time: string
    temperatureC?: number
    windMs?: number
    windGustMs?: number
    humidityPct?: number
    precipMm?: number
    smartSymbol?: number
}

// The "simple" WFS feature format is a flat stream of Time/ParameterName/
// ParameterValue triples (one per BsWfsElement), so a targeted regex is enough —
// no XML dependency. Prefix is tolerated in case the namespace alias ever changes.
const ELEMENT_RE =
    /<(?:\w+:)?Time>(.*?)<\/(?:\w+:)?Time>\s*<(?:\w+:)?ParameterName>(.*?)<\/(?:\w+:)?ParameterName>\s*<(?:\w+:)?ParameterValue>(.*?)<\/(?:\w+:)?ParameterValue>/g

function parseHours(xml: string): HourRecord[] {
    const byTime = new Map<string, HourRecord>()
    for (const m of xml.matchAll(ELEMENT_RE)) {
        const time = m[1]
        const name = m[2]
        const raw = m[3]
        if (time == null || name == null || raw == null) continue
        const value = Number(raw)
        if (!Number.isFinite(value)) continue // FMI uses "NaN" for missing

        let rec = byTime.get(time)
        if (!rec) {
            rec = { time }
            byTime.set(time, rec)
        }
        switch (name.toLowerCase()) {
            case "temperature":
                rec.temperatureC = value
                break
            case "windspeedms":
                rec.windMs = value
                break
            case "windgust":
                rec.windGustMs = value
                break
            case "humidity":
                rec.humidityPct = value
                break
            case "precipitation1h":
                rec.precipMm = value < 0 ? 0 : value
                break
            case "smartsymbol":
                rec.smartSymbol = value
                break
            default:
                break
        }
    }
    // Need at least temperature + symbol to render/rank; keep chronological order.
    return [...byTime.values()]
        .filter((r) => r.temperatureC != null && r.smartSymbol != null)
        .sort((a, b) => a.time.localeCompare(b.time))
}

/** Pick the hour with the highest notability score; ties → earliest hour. */
function mostNotable(hours: HourRecord[]): HourRecord | null {
    let best: HourRecord | null = null
    let bestScore = -Infinity
    for (const h of hours) {
        // hours are chronological and the compare is strict, so ties keep the earliest.
        const score = notabilityScore(h)
        if (score > bestScore) {
            bestScore = score
            best = h
        }
    }
    return best
}

function notabilityScore(h: HourRecord): number {
    let score = symbolSeverity(h.smartSymbol ?? 0)
    const wind = h.windMs ?? 0
    if (wind >= 20) score += 40
    else if (wind >= 14) score += 25
    else if (wind >= 10) score += 10
    const temp = h.temperatureC
    if (temp != null) {
        if (temp <= -10) score += 20
        else if (temp >= 28) score += 15
    }
    return score
}

function toSummary(
    chosen: HourRecord,
    hours: HourRecord[],
    city: string | undefined,
): WeatherSummary {
    const code = chosen.smartSymbol ?? 0
    const applied = applyCondition(chosen)
    const summary: WeatherSummary = {
        time: chosen.time,
        temperatureC: Math.round(chosen.temperatureC ?? 0),
        windMs: Math.round(chosen.windMs ?? 0),
        humidityPct: Math.round(chosen.humidityPct ?? 0),
        precipMm: chosen.precipMm ?? 0,
        smartSymbol: code,
        isNight: code >= 100,
        conditionFi: applied.fi,
        emoji: applied.emoji,
        window: buildWindow(hours),
    }
    if (city) summary.city = city
    if (chosen.windGustMs != null)
        summary.windGustMs = Math.round(chosen.windGustMs)
    return summary
}

function buildWindow(hours: HourRecord[]): WeatherWindow {
    let minTempC = Infinity
    let maxTempC = -Infinity
    let maxWindMs = 0
    let maxGustMs: number | null = null
    let totalPrecipMm = 0
    let dominantCode = 1
    let dominantSev = -1

    for (const h of hours) {
        if (h.temperatureC != null) {
            minTempC = Math.min(minTempC, h.temperatureC)
            maxTempC = Math.max(maxTempC, h.temperatureC)
        }
        if (h.windMs != null) maxWindMs = Math.max(maxWindMs, h.windMs)
        if (h.windGustMs != null)
            maxGustMs = Math.max(maxGustMs ?? 0, h.windGustMs)
        if (h.precipMm != null) totalPrecipMm += h.precipMm
        if (h.smartSymbol != null) {
            const sev = symbolSeverity(h.smartSymbol)
            if (sev > dominantSev) {
                dominantSev = sev
                dominantCode = h.smartSymbol
            }
        }
    }

    return {
        minTempC: Number.isFinite(minTempC) ? Math.round(minTempC) : 0,
        maxTempC: Number.isFinite(maxTempC) ? Math.round(maxTempC) : 0,
        maxWindMs: Math.round(maxWindMs),
        maxGustMs: maxGustMs != null ? Math.round(maxGustMs) : null,
        totalPrecipMm: Math.round(totalPrecipMm * 10) / 10,
        dominantConditionFi: baseCondition(dominantCode).fi,
    }
}

// --- smartsymbol → emoji/description ---------------------------------------

interface Condition {
    emoji: string
    fi: string
    /** Clear/cloudy sky (no precip): wind/cold/night overrides may apply. */
    dry: boolean
}

/**
 * Base emoji + Finnish phrase for a smartsymbol code (day/night share a base;
 * night = day + 100). Overrides for wind/cold/night are applied separately.
 * Table: FMI SmartSymbol reference.
 */
function baseCondition(code: number): Condition {
    switch (code % 100) {
        case 1:
            return { emoji: "☀️", fi: "aurinkoista", dry: true }
        case 2:
            return { emoji: "🌤️", fi: "puolipilvistä", dry: true }
        case 4:
            return { emoji: "⛅", fi: "vaihtelevasti pilvistä", dry: true }
        case 6:
            return { emoji: "☁️", fi: "enimmäkseen pilvistä", dry: true }
        case 7:
            return { emoji: "☁️", fi: "pilvistä", dry: true }
        case 9:
            return { emoji: "🌫️", fi: "sumuista", dry: false }
        case 11:
            return { emoji: "🌦️", fi: "tihkusadetta", dry: false }
        case 14:
            return { emoji: "🌧️", fi: "jäätävää tihkua", dry: false }
        case 17:
            return { emoji: "🌧️", fi: "jäätävää sadetta", dry: false }
        case 21:
            return { emoji: "🌦️", fi: "yksittäisiä sadekuuroja", dry: false }
        case 24:
            return { emoji: "🌦️", fi: "paikoin sadekuuroja", dry: false }
        case 27:
            return { emoji: "🌦️", fi: "sadekuuroja", dry: false }
        case 31:
        case 34:
            return { emoji: "🌧️", fi: "ajoittain heikkoa sadetta", dry: false }
        case 32:
        case 35:
            return { emoji: "🌧️", fi: "ajoittain sadetta", dry: false }
        case 33:
        case 36:
            return { emoji: "🌧️", fi: "ajoittain rankkasadetta", dry: false }
        case 37:
            return { emoji: "🌧️", fi: "heikkoa sadetta", dry: false }
        case 38:
            return { emoji: "🌧️", fi: "sateista", dry: false }
        case 39:
            return { emoji: "🌧️", fi: "rankkasadetta", dry: false }
        case 41:
        case 44:
            return { emoji: "🌨️", fi: "heikkoja räntäkuuroja", dry: false }
        case 42:
        case 45:
            return { emoji: "🌨️", fi: "räntäkuuroja", dry: false }
        case 43:
        case 46:
            return { emoji: "🌨️", fi: "voimakkaita räntäkuuroja", dry: false }
        case 47:
            return { emoji: "🌨️", fi: "heikkoa räntäsadetta", dry: false }
        case 48:
            return { emoji: "🌨️", fi: "räntäsadetta", dry: false }
        case 49:
            return { emoji: "🌨️", fi: "runsasta räntäsadetta", dry: false }
        case 51:
        case 54:
            return { emoji: "🌨️", fi: "heikkoja lumikuuroja", dry: false }
        case 52:
        case 55:
            return { emoji: "🌨️", fi: "lumikuuroja", dry: false }
        case 53:
        case 56:
            return { emoji: "🌨️", fi: "voimakkaita lumikuuroja", dry: false }
        case 57:
            return { emoji: "🌨️", fi: "heikkoa lumisadetta", dry: false }
        case 58:
            return { emoji: "🌨️", fi: "lumisadetta", dry: false }
        case 59:
            return { emoji: "🌨️", fi: "runsasta lumisadetta", dry: false }
        case 61:
        case 64:
        case 67:
            return { emoji: "🌧️", fi: "raekuuroja", dry: false }
        case 71:
            return { emoji: "⛈️", fi: "yksittäisiä ukkoskuuroja", dry: false }
        case 74:
            return { emoji: "⛈️", fi: "paikoin ukkosta", dry: false }
        case 77:
            return { emoji: "⛈️", fi: "ukkosta", dry: false }
        default:
            return { emoji: "🌡️", fi: "vaihtelevaa säätä", dry: true }
    }
}

/**
 * Layered leading emoji/phrase: precip/thunder/snow/fog always win; otherwise, on
 * a dry sky, very strong wind → 💨/🌬️, clear & freezing → 🧊, clear at night → 🌙.
 */
function applyCondition(rec: HourRecord): { emoji: string; fi: string } {
    const code = rec.smartSymbol ?? 0
    const base = baseCondition(code)
    if (base.dry) {
        const wind = rec.windMs ?? 0
        const temp = rec.temperatureC
        const isClear = code % 100 === 1 || code % 100 === 2
        if (wind >= 20) return { emoji: "💨", fi: "erittäin tuulista" }
        if (wind >= 14) return { emoji: "🌬️", fi: "tuulista" }
        if (isClear && temp != null && temp <= -3)
            return { emoji: "🧊", fi: "selkeää pakkasta" }
        if (isClear && code >= 100) return { emoji: "🌙", fi: "selkeää yöllä" }
    }
    return { emoji: base.emoji, fi: base.fi }
}

type PrecipKind = "none" | "rain" | "snow" | "sleet"

function precipKind(code: number): PrecipKind {
    const c = code % 100
    if (c >= 41 && c <= 49) return "sleet"
    if (c >= 51 && c <= 59) return "snow"
    if (
        c === 11 ||
        c === 14 ||
        c === 17 ||
        (c >= 21 && c <= 39) ||
        (c >= 61 && c <= 67) ||
        (c >= 71 && c <= 77)
    )
        return "rain"
    return "none"
}

/** The section's 3rd line: precipitation, keyed off the condition + amount. */
function precipLine(code: number, mm: number, temp: number): string {
    switch (precipKind(code)) {
        case "none":
            return temp < 0 ? "❄️ Ei lumisadetta" : "🌧️ Ei sadetta"
        case "snow":
            return `🌨️ ${snowIntensity(code)}`
        case "sleet":
            return mm > 0 ? `🌨️ Räntäsadetta ${mmFi(mm)} mm` : "🌨️ Räntäsadetta"
        default:
            return mm > 0 ? `🌧️ Sadetta ${mmFi(mm)} mm` : "🌧️ Sadetta"
    }
}

function snowIntensity(code: number): string {
    const c = code % 100
    if (c === 53 || c === 56 || c === 59) return "Runsasta lumisadetta"
    if (c === 51 || c === 54 || c === 57) return "Heikkoa lumisadetta"
    return "Lumisadetta"
}

/** Rough "how much a runner would care" score for picking/summarizing. */
function symbolSeverity(code: number): number {
    const c = code % 100
    if (c >= 71 && c <= 77) return 100 // thunder
    if (c === 14 || c === 17) return 90 // freezing rain/drizzle
    if (c === 39 || c === 49 || c === 59) return 80 // heavy rain/sleet/snow
    if (c === 38 || c === 48 || c === 58) return 65 // moderate
    if (c >= 31 && c <= 36) return 60 // periods of rain
    if (c === 37 || c === 47 || c === 57) return 50 // light
    if (
        (c >= 21 && c <= 27) ||
        (c >= 41 && c <= 46) ||
        (c >= 51 && c <= 56) ||
        (c >= 61 && c <= 67)
    )
        return 45 // showers
    if (c === 11) return 35 // drizzle
    if (c === 9) return 30 // fog
    if (c === 6 || c === 7) return 15 // cloudy
    if (c === 4) return 10 // partly cloudy
    if (c === 2) return 5 // mostly clear
    return 0 // clear / unknown
}

// --- formatting helpers ----------------------------------------------------

function inFinland(lat: number, lon: number): boolean {
    return (
        lat >= FINLAND_BBOX.minLat &&
        lat <= FINLAND_BBOX.maxLat &&
        lon >= FINLAND_BBOX.minLon &&
        lon <= FINLAND_BBOX.maxLon
    )
}

function cityLabel(activity: StravaActivity): string | undefined {
    const c = activity.location_city || activity.location_state
    return c || undefined
}

/** FMI wants ISO 8601 UTC without milliseconds, e.g. 2026-07-06T04:00:00Z. */
function weatherWindow(
    startMs: number,
    durationSec: number,
): { starttime: string; endtime: string } {
    const startHour = Math.floor(startMs / HOUR_MS) * HOUR_MS
    const rawEnd = startMs + Math.max(0, durationSec) * 1000
    let endHour = Math.ceil(rawEnd / HOUR_MS) * HOUR_MS
    if (endHour <= startHour) endHour = startHour + HOUR_MS
    const maxEnd = startHour + MAX_WINDOW_HOURS * HOUR_MS
    if (endHour > maxEnd) endHour = maxEnd
    return { starttime: isoZ(startHour), endtime: isoZ(endHour) }
}

function isoZ(ms: number): string {
    return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z")
}

/** Integer °C with a Unicode minus for sub-zero (e.g. "−6 °C"). */
function tempFi(c: number): string {
    const v = Math.round(c)
    return v < 0 ? `−${Math.abs(v)} °C` : `${v} °C`
}

/** One-decimal mm with a Finnish decimal comma (e.g. "0,8"). */
function mmFi(mm: number): string {
    return (Math.round(mm * 10) / 10).toFixed(1).replace(".", ",")
}
