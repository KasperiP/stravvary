// All Strava API access: OAuth token lifecycle + activity read/update.

import { fetchWithRetry } from "./http.js"

const TOKEN_URL = "https://www.strava.com/oauth/token"
const API_BASE = "https://www.strava.com/api/v3"

/** Sports we treat as "a run" — the only activities this app analyzes. */
const RUN_SPORTS = new Set(["Run", "TrailRun", "VirtualRun"])

/** True if the activity is a run (the app skips everything else). */
export function isRunSport(sport?: string): boolean {
    return sport != null && RUN_SPORTS.has(sport)
}

/** The subset of the Strava activity object we actually read. */
export interface StravaActivity {
    id: number
    name: string
    type?: string
    sport_type?: string
    description?: string | null
    distance?: number
    moving_time?: number
    elapsed_time?: number
    total_elevation_gain?: number
    average_speed?: number
    max_speed?: number
    has_heartrate?: boolean
    average_heartrate?: number
    max_heartrate?: number
    average_cadence?: number // for runs, steps/min per leg (≈ half of full cadence)
    average_watts?: number
    calories?: number
    suffer_score?: number
    start_date?: string // ISO date string, UTC
    start_date_local?: string
    // Location — present on the DetailedActivity from GET /activities/{id} (and
    // start/end latlng on summaries too). Used to fetch weather for Finland runs.
    start_latlng?: [number, number] // [lat, lng]
    end_latlng?: [number, number]
    location_city?: string | null
    location_state?: string | null
    location_country?: string | null
    // Intra-activity detail — present on the DetailedActivity returned by
    // GET /activities/{id}, so these come free with the fetch we already make.
    splits_metric?: StravaSplit[]
    laps?: StravaLap[]
    best_efforts?: StravaBestEffort[]
    segment_efforts?: StravaSegmentEffort[]
}

/** One per-kilometre split (Strava `splits_metric`). */
export interface StravaSplit {
    split: number // 1-based index
    distance?: number
    moving_time?: number
    average_speed?: number
    elevation_difference?: number
    average_heartrate?: number
}

/** One lap — manual or auto (Strava `laps`). Exposes interval/rep execution. */
export interface StravaLap {
    lap_index?: number
    name?: string
    distance?: number
    moving_time?: number
    average_speed?: number
    average_heartrate?: number
    average_cadence?: number
    total_elevation_gain?: number
}

/** A best effort within a run (fastest 1k/5k/… — Strava `best_efforts`). */
export interface StravaBestEffort {
    name?: string
    distance?: number
    elapsed_time?: number
    pr_rank?: number | null // 1/2/3 for a top-3 all-time PR, else null
}

/** One segment traversed during the run (Strava `segment_efforts`). */
export interface StravaSegmentEffort {
    name?: string
    distance?: number
    elapsed_time?: number
    start_date?: string // ISO date string, UTC — locates the effort within the run
    average_heartrate?: number
    max_heartrate?: number
    pr_rank?: number | null // 1/2/3 for the athlete's top-3 time on the segment
    kom_rank?: number | null // 1-10 on the all-time leaderboard at upload; 1 = KOM/CR
}

/** One time-in-zone bucket from GET /activities/{id}/zones. */
export interface HrZoneBucket {
    min: number
    max: number
    time: number // seconds spent in [min, max)
}

/** One configured HR zone boundary from GET /athlete/zones. */
export interface AthleteHrZone {
    min: number
    max: number // the top zone is open-ended: Strava marks it with -1
}

/**
 * Raw activity streams from GET /activities/{id}/streams, flattened to plain
 * arrays (one entry per sample, all the same length as `time`). Strava may
 * downsample long activities, so sample spacing is not guaranteed to be 1 s —
 * consumers must integrate over `time`, never assume a fixed rate.
 */
export interface StravaStreamSet {
    time?: number[] // seconds since activity start
    distance?: number[] // metres, cumulative
    heartrate?: number[]
    velocity_smooth?: number[] // m/s
    altitude?: number[] // metres
    grade_smooth?: number[] // percent
    cadence?: number[] // per-leg, like average_cadence
    moving?: boolean[]
}

/** The subset of the Strava athlete profile we read (from GET /athlete). */
export interface StravaAthlete {
    id?: number
    firstname?: string
    lastname?: string
}

interface StravaTokenResponse {
    access_token: string
    refresh_token: string
    expires_at: number // unix seconds
    athlete?: { firstname?: string; lastname?: string }
}

/**
 * Thrown when the refresh token itself is rejected (revoked / rotated away /
 * wrong scopes). This is NOT recoverable from code — it requires re-running the
 * `/api/auth` flow and updating `STRAVA_REFRESH_TOKEN`.
 */
export class StravaAuthError extends Error {
    override name = "StravaAuthError"
}

// In-instance token cache. Vercel Fluid Compute reuses a warm function instance
// across invocations, so this spares us a token refresh on every webhook event.
// It is best-effort only (a cold start starts empty), never a source of truth.
let cached: {
    accessToken: string
    refreshToken: string
    expiresAt: number
} | null = null

function requireEnv(name: string): string {
    const value = process.env[name]
    if (!value)
        throw new Error(`Missing required environment variable: ${name}`)
    return value
}

/**
 * Return a valid access token, refreshing it via the refresh token when needed.
 *
 * The refresh token is read from `STRAVA_REFRESH_TOKEN` on a cold start and then
 * kept in-instance. Strava *may* hand back a rotated refresh token; when it does
 * we log a loud, actionable warning because an env-var-only deployment cannot
 * persist it on its own (see README → "Keeping it running").
 */
export async function getAccessToken(): Promise<string> {
    const nowSec = Math.floor(Date.now() / 1000)

    // Reuse the cached token while it still has a minute of life left.
    if (cached && cached.expiresAt - 60 > nowSec) {
        return cached.accessToken
    }

    const refreshToken =
        cached?.refreshToken ?? requireEnv("STRAVA_REFRESH_TOKEN")
    const tokens = await refreshAccessToken(refreshToken)

    cached = {
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token,
        expiresAt: tokens.expires_at,
    }

    if (tokens.refresh_token !== refreshToken) {
        console.warn(
            "[strava] Refresh token rotated by Strava. Update STRAVA_REFRESH_TOKEN " +
                `in your environment to keep working across cold starts:\n  ${tokens.refresh_token}`,
        )
    }

    return tokens.access_token
}

async function refreshAccessToken(
    refreshToken: string,
): Promise<StravaTokenResponse> {
    const resp = await fetchWithRetry(TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            client_id: requireEnv("STRAVA_CLIENT_ID"),
            client_secret: requireEnv("STRAVA_CLIENT_SECRET"),
            grant_type: "refresh_token",
            refresh_token: refreshToken,
        }),
    })

    if (!resp.ok) {
        const body = await resp.text()
        // 400 = the refresh token is invalid / revoked / expired. No amount of
        // retrying fixes it — surface a distinct, actionable error type.
        if (resp.status === 400) {
            throw new StravaAuthError(
                `Refresh token rejected (400). Re-authorize at /api/auth and update ` +
                    `STRAVA_REFRESH_TOKEN. Strava said: ${body}`,
            )
        }
        throw new Error(`Strava token refresh failed: ${resp.status} ${body}`)
    }

    return (await resp.json()) as StravaTokenResponse
}

/** Exchange an authorization `code` for tokens (one-time /api/auth flow). */
export async function exchangeAuthCode(
    code: string,
): Promise<StravaTokenResponse> {
    const resp = await fetchWithRetry(TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            client_id: requireEnv("STRAVA_CLIENT_ID"),
            client_secret: requireEnv("STRAVA_CLIENT_SECRET"),
            code,
            grant_type: "authorization_code",
        }),
    })

    if (!resp.ok) {
        throw new Error(
            `Token exchange failed: ${resp.status} ${await resp.text()}`,
        )
    }
    return (await resp.json()) as StravaTokenResponse
}

export async function getActivity(
    activityId: number,
    accessToken: string,
): Promise<StravaActivity> {
    const resp = await fetchWithRetry(`${API_BASE}/activities/${activityId}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
    })
    if (!resp.ok) {
        throw new Error(
            `Strava GET activity failed: ${resp.status} ${await resp.text()}`,
        )
    }
    return (await resp.json()) as StravaActivity
}

interface ZoneSet {
    type?: string // "heartrate" | "power"
    distribution_buckets?: HrZoneBucket[]
}

/**
 * Fetch the activity's heart-rate time-in-zone buckets (GET /activities/{id}/zones).
 *
 * Best-effort: returns null if the call fails or the athlete has no configured HR
 * zones / this activity has no HR zone set. Callers must treat null as "unavailable"
 * — it must never break the summary, which is why the webhook wraps it in a catch.
 */
export async function getActivityZones(
    activityId: number,
    accessToken: string,
): Promise<HrZoneBucket[] | null> {
    const resp = await fetchWithRetry(
        `${API_BASE}/activities/${activityId}/zones`,
        { headers: { Authorization: `Bearer ${accessToken}` } },
    )
    if (!resp.ok) return null

    const zones = (await resp.json()) as ZoneSet[]
    const hr = zones.find((z) => z.type === "heartrate")
    const buckets = hr?.distribution_buckets
    return buckets && buckets.length > 0 ? buckets : null
}

// In-instance cache for the configured zones; only successful fetches are
// cached so a pre-re-auth 401 doesn't stick for the life of the instance.
let cachedAthleteZones: AthleteHrZone[] | null = null

/**
 * Fetch the athlete's configured HR zone boundaries (GET /athlete/zones).
 *
 * Requires the `profile:read_all` scope — under a token authorized without it
 * this returns null (401), which callers must treat as "unavailable". The last
 * zone's `max` is open-ended (Strava sends -1). Cached in-instance on success,
 * like the athlete profile: zone settings never change mid-deploy.
 */
export async function getAthleteZones(
    accessToken: string,
): Promise<AthleteHrZone[] | null> {
    if (cachedAthleteZones) return cachedAthleteZones

    const resp = await fetchWithRetry(`${API_BASE}/athlete/zones`, {
        headers: { Authorization: `Bearer ${accessToken}` },
    })
    if (!resp.ok) return null

    const data = (await resp.json()) as {
        heart_rate?: { zones?: AthleteHrZone[] }
    }
    const zones = data.heart_rate?.zones
    if (!zones || zones.length === 0) return null
    cachedAthleteZones = zones
    return zones
}

/**
 * Fetch the activity's raw data streams (GET /activities/{id}/streams).
 *
 * Best-effort: returns null on any non-OK response (manual and some treadmill
 * activities have no streams and 404) or when the time stream is missing. The
 * result is processed in memory only — it is never sent to the model.
 */
export async function getActivityStreams(
    activityId: number,
    accessToken: string,
): Promise<StravaStreamSet | null> {
    const keys =
        "time,distance,heartrate,velocity_smooth,altitude,grade_smooth,cadence,moving"
    const resp = await fetchWithRetry(
        `${API_BASE}/activities/${activityId}/streams?keys=${keys}&key_by_type=true`,
        { headers: { Authorization: `Bearer ${accessToken}` } },
    )
    if (!resp.ok) return null

    const raw = (await resp.json()) as Record<
        string,
        { data?: unknown[] } | undefined
    >
    const streams: StravaStreamSet = {}
    for (const key of keys.split(",") as Array<keyof StravaStreamSet>) {
        const data = raw[key]?.data
        if (Array.isArray(data) && data.length > 0) {
            streams[key] = data as never
        }
    }
    if (!streams.time || streams.time.length === 0) return null
    return streams
}

// In-instance athlete-profile cache. The name never changes mid-deploy, so we
// fetch it once per warm instance instead of on every webhook event.
let cachedAthlete: StravaAthlete | null = null

/** Fetch the authenticated athlete's profile (GET /athlete), cached in-instance. */
export async function getAthlete(accessToken: string): Promise<StravaAthlete> {
    if (cachedAthlete) return cachedAthlete

    const resp = await fetchWithRetry(`${API_BASE}/athlete`, {
        headers: { Authorization: `Bearer ${accessToken}` },
    })
    if (!resp.ok) {
        throw new Error(
            `Strava GET athlete failed: ${resp.status} ${await resp.text()}`,
        )
    }
    cachedAthlete = (await resp.json()) as StravaAthlete
    return cachedAthlete
}

interface ListActivitiesOptions {
    /** Only activities after this instant (epoch seconds). */
    after?: number
    /** Only activities before this instant (epoch seconds). */
    before?: number
    /** Page size (Strava caps this at 200). */
    perPage?: number
}

/**
 * List the authenticated athlete's activities (GET /athlete/activities).
 *
 * Returns the lighter `SummaryActivity` shape — HR / suffer_score / watts are
 * present only when they were recorded, so callers must null-check. We fetch a
 * single page (a ~5-week window sits well under 200 activities for a normal
 * athlete) and warn if the page comes back full, since that hints at truncation.
 */
export async function listAthleteActivities(
    accessToken: string,
    { after, before, perPage = 200 }: ListActivitiesOptions = {},
): Promise<StravaActivity[]> {
    const params = new URLSearchParams({ per_page: String(perPage) })
    if (after != null) params.set("after", String(after))
    if (before != null) params.set("before", String(before))

    const resp = await fetchWithRetry(
        `${API_BASE}/athlete/activities?${params.toString()}`,
        { headers: { Authorization: `Bearer ${accessToken}` } },
    )
    if (!resp.ok) {
        throw new Error(
            `Strava list activities failed: ${resp.status} ${await resp.text()}`,
        )
    }

    const activities = (await resp.json()) as StravaActivity[]
    if (activities.length >= perPage) {
        console.warn(
            `[strava] listAthleteActivities returned a full page (${perPage}); ` +
                "the window may be truncated. Consider paginating.",
        )
    }
    return activities
}

export async function updateActivityDescription(
    activityId: number,
    description: string,
    accessToken: string,
): Promise<void> {
    const resp = await fetchWithRetry(`${API_BASE}/activities/${activityId}`, {
        method: "PUT",
        headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({ description }),
    })
    if (!resp.ok) {
        throw new Error(
            `Strava update failed: ${resp.status} ${await resp.text()}`,
        )
    }
}
