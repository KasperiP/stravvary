# Strava AI Summary

A tiny Vercel app (2 TypeScript serverless functions, no framework) that listens for new Strava activities via webhook and appends an AI-generated summary to the activity description using the OpenAI API.

The summary is a short **Finnish** coaching-style analysis: it refers to the athlete by first name and reasons about the workout in the context of the last 7 and 28 days of training (pace vs. normal, weekly intensity load, recovery balance) rather than describing the single activity in isolation.

Written in TypeScript (strict, NodeNext). Type-check locally with `pnpm install && pnpm typecheck`; Vercel compiles the functions on deploy.

## How it works

1. You finish a workout → Strava sends a `create` event to `/api/webhook`
2. The function acks immediately, then in the background:
   - refreshes your Strava access token
   - fetches the activity stats
   - fetches your name and your last 28 days of activities to build a training context (weekly/monthly load, intensity distribution, pace vs. your normal)
   - asks OpenAI for a short Finnish coaching analysis of the workout in that context
   - appends it to the description (marked with 🤖 so it never double-processes)

Only `create` events are processed — `update` events are ignored on purpose, otherwise editing the description would trigger an infinite loop.

## Setup

### 1. Create a Strava API app

Go to https://www.strava.com/settings/api and create an app. Note the **Client ID** and **Client Secret**. Set the "Authorization Callback Domain" to your Vercel domain (e.g. `your-app.vercel.app`).

### 2. Deploy to Vercel

```bash
npm i -g vercel   # if you don't have it
vercel deploy --prod
```

Then in the Vercel dashboard (Project → Settings → Environment Variables) add:

| Variable | Value |
|---|---|
| `STRAVA_CLIENT_ID` | from step 1 |
| `STRAVA_CLIENT_SECRET` | from step 1 |
| `STRAVA_VERIFY_TOKEN` | any random string you invent |
| `OPENAI_API_KEY` | from https://platform.openai.com/api-keys |
| `OPENAI_MODEL` | optional, defaults to `gpt-4o` |
| `STRAVA_ATHLETE_ID` | optional; if set, only that athlete's activities are processed |
| `STRAVA_REFRESH_TOKEN` | you'll get this in step 3 |

Redeploy after adding variables.

### 3. Authorize your Strava account

Open `https://your-app.vercel.app/api/auth` in a browser, click "Authorize" on Strava, and copy the `STRAVA_REFRESH_TOKEN` shown. Add it to the Vercel env vars and redeploy.

> The refresh token needs the `activity:read_all,activity:write` scopes — the auth helper requests them for you. The token shown on the "My API Application" settings page only has `read` scope and will NOT work.

### 4. Create the webhook subscription

Once the app is deployed and your `.env` has `STRAVA_CLIENT_ID`, `STRAVA_CLIENT_SECRET`, `STRAVA_VERIFY_TOKEN` and `APP_BASE_URL` (see `.env.example`), run the helper:

```bash
scripts/webhook.sh          # create the subscription
scripts/webhook.sh list     # show the current subscription
scripts/webhook.sh delete <id>
```

Strava calls your endpoint with a validation GET (answered by `api/webhook.ts`) and returns a subscription `id`. Done — record a workout and the summary appears in the description within a few seconds. Strava allows only **one** subscription per app, so if `create` reports one already exists, `list` then `delete <id>` and retry.

<details>
<summary>Equivalent raw curl commands</summary>

```bash
# create
curl -X POST https://www.strava.com/api/v3/push_subscriptions \
  -F client_id=YOUR_CLIENT_ID \
  -F client_secret=YOUR_CLIENT_SECRET \
  -F callback_url=https://your-app.vercel.app/api/webhook \
  -F verify_token=YOUR_STRAVA_VERIFY_TOKEN

# list
curl -G https://www.strava.com/api/v3/push_subscriptions \
  -d client_id=YOUR_CLIENT_ID -d client_secret=YOUR_CLIENT_SECRET

# delete
curl -X DELETE "https://www.strava.com/api/v3/push_subscriptions/SUB_ID?client_id=YOUR_CLIENT_ID&client_secret=YOUR_CLIENT_SECRET"
```
</details>

## Keeping it running (does it work "infinitely"?)

Mostly yes — with one caveat worth understanding.

**Access tokens** expire every 6 hours. That's a non-issue: every event refreshes the access token on demand from the long-lived refresh token (and caches it in-instance so warm invocations don't re-refresh). Outbound calls have timeouts and retry transient failures / rate limits with backoff.

**The refresh token** is the thing that has to survive forever. In normal operation Strava keeps handing back the *same* refresh token, so this runs indefinitely with zero maintenance. It stops working only if the refresh token is **invalidated**, which happens when:

1. You revoke the app at [strava.com/settings/apps](https://www.strava.com/settings/apps), or
2. You re-authorize with different scopes, or
3. Strava rotates the token (rare, but the API explicitly allows it).

Cases 1 and 2 require you to re-run `/api/auth` and update `STRAVA_REFRESH_TOKEN` no matter what — there's no way around a human re-authorizing. Case 3 is the only one that can silently break an env-var-only deployment, because **a serverless function can't write a new value back into its own environment variable.**

The code is defensive about all three:
- A rejected refresh token surfaces as a distinct `StravaAuthError` in the logs with a "re-authorize at /api/auth" message, instead of a generic failure.
- If Strava ever *does* rotate the token, the new value is logged with a `console.warn` telling you exactly what to paste into `STRAVA_REFRESH_TOKEN`.

> **Want fully hands-off self-healing against rotation (case 3)?** Store the refresh token in a persistent key-value store (e.g. Upstash Redis or Vercel Blob via the Marketplace) instead of an env var, so a rotated token is written back automatically. The token code is already isolated in `lib/strava.ts` to make that a small change. For a personal app this is usually overkill — rotation is rare and you'd get a loud warning anyway.

## Notes

- Strava allows **one webhook subscription per API app**, and it receives events for all athletes who authorized your app (for personal use, that's just you).
- Background work uses `waitUntil` from `@vercel/functions`, so the webhook responds within Strava's 2-second limit while processing continues.
- To change the summary style/language, edit the prompt in `lib/openai.ts` (`SYSTEM_PROMPT` / `generateSummary`). The training-context aggregation (window sizes, intensity thresholds) lives in `lib/context.ts`.
- The default model is `gpt-4o`. If you point `OPENAI_MODEL` at a gpt-5-class reasoning model, note that those expect `max_completion_tokens` instead of `max_tokens` and may reject a custom `temperature` — see the comment in `lib/openai.ts`.
