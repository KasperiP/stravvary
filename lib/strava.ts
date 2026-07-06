// All Strava API access: OAuth token lifecycle + activity read/update.

import { fetchWithRetry } from "./http.js"

const TOKEN_URL = "https://www.strava.com/oauth/token"
const API_BASE = "https://www.strava.com/api/v3"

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
    has_heartrate?: boolean
    average_heartrate?: number
    max_heartrate?: number
    average_watts?: number
    suffer_score?: number
    start_date?: string // ISO date string, UTC
    start_date_local?: string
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
 * single page (a 28-day window sits well under 200 activities for a normal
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
