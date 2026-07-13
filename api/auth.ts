// One-time setup helper.
// Visit /api/auth in your browser to authorize the app with your Strava account
// and get the STRAVA_REFRESH_TOKEN to paste into your Vercel env vars.

import type { VercelRequest, VercelResponse } from "@vercel/node"

import { exchangeAuthCode } from "../lib/strava.js"

const SCOPE = "activity:read_all,activity:write,profile:read_all"

export default async function handler(
    req: VercelRequest,
    res: VercelResponse,
): Promise<void> {
    const clientId = process.env.STRAVA_CLIENT_ID
    if (!clientId) {
        res.status(500).send("STRAVA_CLIENT_ID is not configured.")
        return
    }

    const redirectUri = `https://${req.headers.host}/api/auth`
    const code = firstValue(req.query["code"])
    const error = firstValue(req.query["error"])

    if (error) {
        res.status(400).send(`Strava authorization error: ${error}`)
        return
    }

    // Step 1: no code yet -> send the user to Strava's authorize page.
    if (!code) {
        const url =
            `https://www.strava.com/oauth/authorize` +
            `?client_id=${encodeURIComponent(clientId)}` +
            `&redirect_uri=${encodeURIComponent(redirectUri)}` +
            `&response_type=code` +
            `&approval_prompt=auto` +
            `&scope=${encodeURIComponent(SCOPE)}`
        res.redirect(302, url)
        return
    }

    // Step 2: exchange the code for tokens.
    try {
        const data = await exchangeAuthCode(code)
        const athlete =
            `${data.athlete?.firstname ?? ""} ${data.athlete?.lastname ?? ""}`.trim()

        res.setHeader("Content-Type", "text/html; charset=utf-8")
        res.status(200).send(`
    <h2>Success ✅</h2>
    <p>Add this to your Vercel environment variables, then redeploy:</p>
    <pre>STRAVA_REFRESH_TOKEN=${escapeHtml(data.refresh_token)}</pre>
    <p>Authorized athlete: ${escapeHtml(athlete)}</p>
    <p>You can now delete or ignore this page.</p>
  `)
    } catch (err) {
        res.status(500).send(err instanceof Error ? err.message : "Token exchange failed")
    }
}

/** Query params can arrive as string | string[]; take the first value. */
function firstValue(value: string | string[] | undefined): string | undefined {
    return Array.isArray(value) ? value[0] : value
}

function escapeHtml(input: string): string {
    return input
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
}
