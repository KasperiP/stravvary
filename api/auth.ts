// One-time setup helper.
// Visit /api/auth in your browser, click "Connect with Strava" to authorize the
// app with your Strava account, and copy the STRAVA_REFRESH_TOKEN it shows into
// your Vercel env vars.

import type { VercelRequest, VercelResponse } from "@vercel/node"

import { exchangeAuthCode } from "../lib/strava.js"

const SCOPE = "activity:read_all,activity:write,profile:read_all"

export default async function handler(
    req: VercelRequest,
    res: VercelResponse,
): Promise<void> {
    const clientId = process.env.STRAVA_CLIENT_ID
    if (!clientId) {
        sendPage(
            res,
            500,
            errorPage(
                "Missing configuration",
                "<code>STRAVA_CLIENT_ID</code> is not set. Add it to your Vercel environment variables and redeploy.",
                { retry: false },
            ),
        )
        return
    }

    const redirectUri = `https://${req.headers.host}/api/auth`
    const code = firstValue(req.query["code"])
    const error = firstValue(req.query["error"])

    if (error) {
        sendPage(
            res,
            400,
            errorPage(
                "Authorization failed",
                `Strava returned <code>${escapeHtml(error)}</code>. If you denied access by accident, just try again.`,
            ),
        )
        return
    }

    // Step 1: no code yet -> show a landing page with a "Connect with Strava" button.
    if (!code) {
        const url =
            `https://www.strava.com/oauth/authorize` +
            `?client_id=${encodeURIComponent(clientId)}` +
            `&redirect_uri=${encodeURIComponent(redirectUri)}` +
            `&response_type=code` +
            `&approval_prompt=auto` +
            `&scope=${encodeURIComponent(SCOPE)}`
        sendPage(res, 200, landingPage(url))
        return
    }

    // Step 2: exchange the code for tokens.
    try {
        const data = await exchangeAuthCode(code)
        const athlete =
            `${data.athlete?.firstname ?? ""} ${data.athlete?.lastname ?? ""}`.trim()
        sendPage(res, 200, successPage(athlete, data.refresh_token))
    } catch (err) {
        sendPage(
            res,
            500,
            errorPage(
                "Token exchange failed",
                escapeHtml(
                    err instanceof Error
                        ? err.message
                        : "Token exchange failed",
                ),
            ),
        )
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

// ---------------------------------------------------------------------------
// Page rendering (Strava-branded, self-contained HTML)
// ---------------------------------------------------------------------------

interface Page {
    title: string
    content: string
    script?: string
}

function landingPage(authorizeUrl: string): Page {
    return {
        title: "Connect with Strava",
        content: `
      <h1>Connect your Strava account</h1>
      <p class="lead">
        One-time setup: authorize this app so it can append an AI coaching
        summary to your new runs. You'll get a <code>STRAVA_REFRESH_TOKEN</code>
        to add to your Vercel environment variables.
      </p>
      <ul class="scopes">
        <li>${checkIcon()}<span><b>Read all activities</b> — builds your recent training context</span></li>
        <li>${checkIcon()}<span><b>Update activities</b> — appends the summary to the description</span></li>
        <li>${checkIcon()}<span><b>Read profile</b> — uses your configured heart-rate zones</span></li>
      </ul>
      <a class="btn" href="${escapeHtml(authorizeUrl)}">${stravaMark(20)}Connect with Strava</a>
      <p class="fine">You'll be redirected to strava.com to approve access.</p>`,
    }
}

function successPage(athlete: string, refreshToken: string): Page {
    return {
        title: "Connected",
        content: `
      <span class="badge">${checkIcon()}Authorized${athlete ? ` as ${escapeHtml(athlete)}` : ""}</span>
      <h1>You're connected!</h1>
      <p class="lead">Add this refresh token to your Vercel environment variables, then redeploy:</p>
      <div class="tokenbox">
        <div class="tokenbar">
          <span>STRAVA_REFRESH_TOKEN</span>
          <button class="copy" onclick="copyToken(this)">Copy</button>
        </div>
        <code id="token">${escapeHtml(refreshToken)}</code>
      </div>
      <ol class="steps">
        <li>In Vercel, open <b>Settings &rarr; Environment Variables</b> and set <code>STRAVA_REFRESH_TOKEN</code></li>
        <li>Redeploy the app</li>
        <li>Done — you can close this page</li>
      </ol>`,
        script: `
    <script>
      function copyToken(btn) {
        navigator.clipboard.writeText(document.getElementById("token").textContent).then(() => {
          btn.textContent = "Copied!"
          setTimeout(() => { btn.textContent = "Copy" }, 1600)
        })
      }
    </script>`,
    }
}

function errorPage(
    title: string,
    messageHtml: string,
    { retry = true }: { retry?: boolean } = {},
): Page {
    return {
        title,
        content: `
      <h1>${escapeHtml(title)}</h1>
      <p class="lead">${messageHtml}</p>
      ${retry ? `<a class="btn" href="/api/auth">${stravaMark(20)}Try again</a>` : ""}`,
    }
}

function sendPage(res: VercelResponse, status: number, page: Page): void {
    res.setHeader("Content-Type", "text/html; charset=utf-8")
    res.status(status).send(renderPage(page))
}

function renderPage({ title, content, script = "" }: Page): string {
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)} · Strava AI Summary</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0 }
    :root {
      --orange: #fc5200;
      --orange-press: #e34a00;
      --ink: #242428;
      --muted: #6d6d78;
      --line: #e6e6eb;
      --bg: #f7f7fa;
      --card: #ffffff;
      --code-bg: #f4f4f6;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --ink: #f2f2f4;
        --muted: #a0a0ab;
        --line: #37373d;
        --bg: #131316;
        --card: #1f1f24;
        --code-bg: #17171b;
      }
    }
    body {
      font-family: -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      background: radial-gradient(1200px 500px at 50% -10%, rgba(252, 82, 0, .16), transparent 70%), var(--bg);
      color: var(--ink);
      min-height: 100vh;
      display: flex; align-items: center; justify-content: center;
      padding: 24px;
    }
    .card {
      width: 100%; max-width: 480px;
      background: var(--card);
      border: 1px solid var(--line);
      border-radius: 16px;
      overflow: hidden;
      box-shadow: 0 20px 50px rgba(36, 36, 40, .14);
    }
    .brand {
      display: flex; align-items: center; gap: 10px;
      padding: 18px 28px;
      background: linear-gradient(135deg, #fc5200, #ff7c33);
      color: #fff; font-weight: 700; font-size: 15px; letter-spacing: .2px;
    }
    .content { padding: 28px }
    h1 { font-size: 22px; margin-bottom: 10px }
    .lead { color: var(--muted); font-size: 15px; line-height: 1.55; margin-bottom: 22px }
    p code, li code {
      background: var(--code-bg);
      border: 1px solid var(--line);
      border-radius: 5px;
      padding: 1px 6px;
      font: 13px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    }
    .scopes { list-style: none; display: grid; gap: 12px; margin-bottom: 26px }
    .scopes li { display: flex; gap: 10px; align-items: flex-start; font-size: 14px; line-height: 1.5; color: var(--muted) }
    .scopes b { color: var(--ink) }
    .scopes svg { flex: none; margin-top: 2px }
    .btn {
      display: flex; align-items: center; justify-content: center; gap: 10px;
      width: 100%;
      background: var(--orange); color: #fff;
      font-weight: 700; font-size: 16px;
      padding: 14px 20px; border-radius: 10px;
      text-decoration: none;
      transition: background .15s ease;
    }
    .btn:hover { background: var(--orange-press) }
    .btn:active { transform: translateY(1px) }
    .fine { margin-top: 14px; text-align: center; font-size: 12.5px; color: var(--muted) }
    .badge {
      display: inline-flex; align-items: center; gap: 8px;
      background: rgba(252, 82, 0, .1); color: var(--orange);
      font-weight: 700; font-size: 13px;
      padding: 6px 12px; border-radius: 999px;
      margin-bottom: 14px;
    }
    .tokenbox { border: 1px solid var(--line); border-radius: 10px; overflow: hidden; margin-bottom: 22px }
    .tokenbar {
      display: flex; justify-content: space-between; align-items: center;
      padding: 8px 8px 8px 12px;
      background: var(--code-bg);
      border-bottom: 1px solid var(--line);
      font-size: 12px; font-weight: 600; letter-spacing: .4px; color: var(--muted);
    }
    .tokenbox > code {
      display: block; padding: 14px;
      font: 13px/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      word-break: break-all;
    }
    .copy {
      border: 0; background: var(--orange); color: #fff;
      font-weight: 600; font-size: 12px;
      padding: 5px 12px; border-radius: 6px;
      cursor: pointer;
    }
    .copy:hover { background: var(--orange-press) }
    .steps { margin-left: 18px; font-size: 14.5px; line-height: 1.8; color: var(--muted) }
    .steps b { color: var(--ink) }
  </style>
</head>
<body>
  <main class="card">
    <header class="brand">${stravaMark(18)}<span>Strava AI Summary</span></header>
    <section class="content">${content}
    </section>
  </main>${script}
</body>
</html>`
}

/** The Strava chevron mark as an inline SVG (inherits currentColor). */
function stravaMark(size: number): string {
    return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M15.387 17.944l-2.089-4.116h-3.065L15.387 24l5.15-10.172h-3.066m-7.008-5.599l2.836 5.598h4.172L10.463 0l-7 13.828h4.169"/></svg>`
}

function checkIcon(): string {
    return `<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="8" fill="#fc5200" fill-opacity=".14"/><path d="M4.6 8.2l2.3 2.3 4.5-4.6" stroke="#fc5200" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" fill="none"/></svg>`
}
