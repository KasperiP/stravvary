<img src="./.github/stravvary.png" alt="Strava AI Summary GitHub-repository banner">

# Strava AI Summary

A tiny Vercel app (3 TypeScript serverless functions, no framework) that listens for new Strava **runs** via webhook and appends an AI-generated coaching analysis to the activity description using the OpenAI API. It is running-focused: other activity types (rides, swims, …) are ignored.

The summary is a short **Finnish** coaching-style analysis: it refers to the athlete by first name and reasons about the run using its **per-kilometre splits, laps, best efforts and heart-rate time-in-zone**, set against the current calendar week and month plus a rolling 28 days of training (pace vs. normal, weekly intensity load, recovery balance) — rather than describing the single activity in isolation.

An example, as it appears in the activity description:

<img src="./.github/summary_example.png" alt="Example of a generated Finnish coaching summary appended to a Strava activity description">


Written in TypeScript (strict, NodeNext). Type-check locally with `pnpm install && pnpm typecheck`; Vercel compiles the functions on deploy.

## How it works

1. You finish a run → Strava sends a `create` event to `/api/webhook`
2. The function acks immediately, then in the background:
   - refreshes your Strava access token
   - fetches the activity (its per-km splits, laps and best efforts come free in this response)
   - **skips it unless it's a run** (`Run`/`TrailRun`/`VirtualRun`) — nothing is written for other sports
   - fetches this run's heart-rate time-in-zone, your name, and your last ~5 weeks of activities to build a training context (calendar week/month load so far, a rolling 28-day baseline, intensity distribution, pace vs. your normal)
   - asks OpenAI for a short Finnish coaching analysis — pacing/splits, interval execution, best efforts and zone distribution — of the run in that context
   - appends it to the description (marked with ⚙️ so it never double-processes)

Only `create` events are processed — `update` events are ignored on purpose, otherwise editing the description would trigger an infinite loop.

### Retrying a failed run

If processing fails (e.g. a transient OpenAI error), nothing is written to Strava — and the run can be reprocessed manually:

```
GET https://your-app.vercel.app/api/retry?id=<activityId>&token=<STRAVA_VERIFY_TOKEN>
```

This re-runs the exact same pipeline and reports the outcome (`summary-added`, `already-summarized`, or `not-a-run`). It's safe to call repeatedly: the ⚙️ marker check makes an already-summarized activity a no-op, so a retry can never double-post. If Telegram notifications are configured, every failure message includes this link ready-made — one tap retries the run.

## Cost

One OpenAI call per run. The default model is **`gpt-5.6-terra`** at `reasoning_effort=high`; the worked example below is priced for the cheaper **`gpt-5.4-mini`** (a small reasoning model) at `reasoning_effort=medium`. Rough per-run token usage:

|             | Input tokens (system prompt + run data + context) | Output tokens (visible text + hidden reasoning)   |
| ----------- | ------------------------------------------------- | ------------------------------------------------- |
| Typical run | ~2,000                                            | ~2,000                                            |
| Range       | ~1,500 (short easy) – ~3,000 (long / interval)    | ~1,000 – ~4,000 (the `max_completion_tokens` cap) |

At gpt-5.4-mini standard pricing — **$0.75 / 1M input, $4.50 / 1M output** (OpenAI API pricing, retrieved 2026-07-06):

```
cost per run ≈ (input_tokens × $0.75 + output_tokens × $4.50) / 1,000,000
```

- **Typical ≈ $0.01 per run** (~$0.0015 input + ~$0.009 output).
- Realistic range ≈ **$0.006 – $0.02 per run**. At ~20 runs/month that's **~$0.2/month**.
- Output (mostly hidden reasoning) dominates, so the biggest levers are lowering `OPENAI_REASONING_EFFORT` (`medium` → `low`) or pointing `OPENAI_MODEL` at a bigger model like `gpt-5.5` (≈7× the cost) for more depth. Prompt caching ($0.075/1M input) barely moves the total since output dominates.

These are estimates — hidden reasoning tokens vary per run, and prices change, so re-check against [current OpenAI pricing](https://openai.com/api/pricing/).

## Setup

### 1. Create a Strava API app

Go to https://www.strava.com/settings/api and create an app. Note the **Client ID** and **Client Secret**. Set the "Authorization Callback Domain" to your Vercel domain (e.g. `your-app.vercel.app`).

### 2. Deploy to Vercel

```bash
npm i -g vercel   # if you don't have it
vercel deploy --prod
```

Then in the Vercel dashboard (Project → Settings → Environment Variables) add:

| Variable                  | Value                                                                                                      |
| ------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `STRAVA_CLIENT_ID`        | from step 1                                                                                                |
| `STRAVA_CLIENT_SECRET`    | from step 1                                                                                                |
| `STRAVA_VERIFY_TOKEN`     | any random string you invent — used for the webhook handshake and to authenticate `/api/retry`             |
| `OPENAI_API_KEY`          | from https://platform.openai.com/api-keys                                                                  |
| `OPENAI_MODEL`            | optional, defaults to `gpt-5.6-terra`                                                                      |
| `OPENAI_REASONING_EFFORT` | optional; `none`/`low`/`medium`/`high`/`xhigh`, defaults to `high`                                         |
| `STRAVA_ATHLETE_ID`       | optional; if set, only that athlete's activities are processed                                             |
| `RUNNER_DOB`              | optional; runner's date of birth (`YYYY-MM-DD`) for an age-based max-HR estimate; defaults to `2002-01-30` |
| `TELEGRAM_BOT_TOKEN`      | optional; Telegram bot token (from @BotFather) to also receive the summary/errors                          |
| `TELEGRAM_CHAT_ID`        | optional; the chat to notify — set alongside `TELEGRAM_BOT_TOKEN`                                          |
| `STRAVA_REFRESH_TOKEN`    | you'll get this in step 3                                                                                  |

Redeploy after adding variables.

### 3. Authorize your Strava account

Open `https://your-app.vercel.app` in a browser (every non-API path redirects to `/api/auth`), click **Connect with Strava**, click "Authorize" on Strava, and copy the `STRAVA_REFRESH_TOKEN` shown. Add it to the Vercel env vars and redeploy.

> The refresh token needs the `activity:read_all,activity:write,profile:read_all` scopes — the auth helper requests them for you (`profile:read_all` lets the summary use your configured HR zones instead of an age-based estimate). The token shown on the "My API Application" settings page only has `read` scope and will NOT work.

> **Upgrading from a token authorized before `profile:read_all` was added?** The app keeps working (configured HR zones just come back empty), but to pick them up you must re-authorize once. Do it back-to-back: deploy the new code, open `/api/auth` and authorize, then immediately update `STRAVA_REFRESH_TOKEN` and redeploy — re-authorizing with new scopes invalidates the old refresh token, so summaries fail between the re-auth and the redeploy.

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

**Access tokens** expire every 6 hours. That's a non-issue: every event refreshes the access token on demand from the long-lived refresh token (and caches it in-instance so warm invocations don't re-refresh). Outbound calls have timeouts and retry transient failures / rate limits with backoff — including OpenAI's occasional spurious 401 "insufficient permissions" responses, which are treated as transient for the OpenAI call only.

**The refresh token** is the thing that has to survive forever. In normal operation Strava keeps handing back the _same_ refresh token, so this runs indefinitely with zero maintenance. It stops working only if the refresh token is **invalidated**, which happens when:

1. You revoke the app at [strava.com/settings/apps](https://www.strava.com/settings/apps), or
2. You re-authorize with different scopes, or
3. Strava rotates the token (rare, but the API explicitly allows it).

Cases 1 and 2 require you to re-run `/api/auth` and update `STRAVA_REFRESH_TOKEN` no matter what — there's no way around a human re-authorizing. Case 3 is the only one that can silently break an env-var-only deployment, because **a serverless function can't write a new value back into its own environment variable.**

The code is defensive about all three:

- A rejected refresh token surfaces as a distinct `StravaAuthError` in the logs with a "re-authorize at /api/auth" message, instead of a generic failure.
- If Strava ever _does_ rotate the token, the new value is logged with a `console.warn` telling you exactly what to paste into `STRAVA_REFRESH_TOKEN`.

> **Want fully hands-off self-healing against rotation (case 3)?** Store the refresh token in a persistent key-value store (e.g. Upstash Redis or Vercel Blob via the Marketplace) instead of an env var, so a rotated token is written back automatically. The token code is already isolated in `lib/strava.ts` to make that a small change. For a personal app this is usually overkill — rotation is rare and you'd get a loud warning anyway.

## Notes

- Strava allows **one webhook subscription per API app**, and it receives events for all athletes who authorized your app (for personal use, that's just you).
- Background work uses `waitUntil` from `@vercel/functions`, so the webhook responds within Strava's 2-second limit while processing continues.
- **Optional Telegram notifications:** set `TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID` (see `.env.example`) to also receive the added summary on success, and an error message on failure — both with the total processing time. It's best-effort with no new dependencies (`lib/telegram.ts`): unset the vars to disable it, and a Telegram hiccup never affects the Strava write. Failure messages carry a one-tap 🔁 retry link to `/api/retry`, plus a distinct hint when Strava auth needs re-authorizing at `/api/auth`.
- The analysis classifies effort using the Finnish running zones **PK1/PK2** (peruskestävyys), **VK1/VK2** (vauhtikestävyys) and **MK** (maksimikestävyys), anchored to the athlete's configured Strava HR zones when available (`GET /athlete/zones`, needs `profile:read_all`), falling back to an estimated max HR — the higher of the measured recent peak and an age-based value (Tanaka, `208 − 0.7 × age`) derived from `RUNNER_DOB` (see `hr_max_reference` in `lib/context.ts`).
- Beyond raw stats, the payload carries **precomputed conclusions** so the model never does arithmetic: pacing shape and HR drift from the per-km splits (`lib/metrics.ts`), an acute:chronic load ratio and an aerobic efficiency-factor trend from the 35-day history, plus stream-derived aerobic decoupling, grade-adjusted pace (Minetti) and surge/fade facts (`lib/streams.ts`). Streams are reduced in memory — the time series itself is never sent to the model.
- To change the summary style/language, edit the prompt in `lib/openai.ts` (`SYSTEM_PROMPT` / `generateSummary`). The training-context aggregation (window sizes, intensity thresholds) lives in `lib/context.ts`.
- Broken/test recordings (near-zero distance **and** duration) skip the AI call and get a short honest "nothing to analyze" note instead of a fabricated analysis. The thresholds are `MIN_ANALYZABLE_DISTANCE_M` / `MIN_ANALYZABLE_MOVING_SECONDS` in `lib/openai.ts`.
- The default model is `gpt-5.6-terra`, a reasoning ("thinking") model. Reasoning depth defaults to `high`; override it with `OPENAI_REASONING_EFFORT` (`none`/`low`/`medium`/`high`/`xhigh`). Override the model with `OPENAI_MODEL` (e.g. `gpt-5.4-mini` for a cheaper option, see [Cost](#cost)) — the code auto-detects reasoning models (o-series / `gpt-5`+) and sends the right request shape (`max_completion_tokens` + `reasoning_effort`, no custom `temperature`); pointing it at `gpt-4o` transparently falls back to the classic `max_tokens` + `temperature` shape. See `isReasoningModel` in `lib/openai.ts`.
