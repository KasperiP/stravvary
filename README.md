<img src="./.github/stravvary.png" alt="Strava AI Summary GitHub-repository banner">

# Strava AI Summary

**Stravvary** (from **Strava** + **summary**) is a lightweight Vercel application built without a framework.

It uses **Strava Webhooks** to automatically detect newly uploaded runs. After each run, it generates an AI-powered coaching analysis using the **Claude API** (Anthropic) and appends the summary to the activity's description on Strava.

## How it works

1. You finish a run → Strava sends a `create` event to `/api/webhook`
2. The function acks within Strava's 2-second limit, then continues in the background (`waitUntil`):
   - refreshes your Strava access token
   - fetches the activity and **skips it unless it's a run** (`Run`/`TrailRun`/`VirtualRun`)
   - pulls this run's heart-rate zones, your last ~13 months of activities and the details of the previous three runs and the last run on the same route to build a training context (weekly/monthly load, a rolling 28-day baseline, the last 10 days run by run, a same-route comparison, longer-horizon milestones) — about ten Strava calls per run
   - asks Claude for a short Finnish coaching analysis of the run in that context; the earlier runs' analyses are passed along so each new one picks a fresh angle instead of repeating the last
   - appends it to the description, marked with ⚙️ so it never double-processes

Only `create` events are processed. `update` events are ignored on purpose, otherwise editing the description would trigger an infinite loop. If processing fails, nothing is written to Strava and the run can be retried (see step 5 below).

## Get started

### 1. Create a Strava API app

Go to https://www.strava.com/settings/api and create an app. Note the **Client ID** and **Client Secret**, and set the "Authorization Callback Domain" to your Vercel domain (e.g. `your-app.vercel.app`, you can come back and update this after deploying).

### 2. Deploy to Vercel

[![Deploy with Vercel](https://vercel.com/button)](<https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2FKasperiP%2Fstravvary&env=STRAVA_CLIENT_ID,STRAVA_CLIENT_SECRET,STRAVA_VERIFY_TOKEN,ANTHROPIC_API_KEY&envDescription=Strava%20API%20app%20credentials%2C%20a%20random%20webhook%20verify%20token%20and%20an%20Anthropic%20API%20key.%20STRAVA_REFRESH_TOKEN%20is%20added%20after%20deploying%20(step%203).&envLink=https%3A%2F%2Fgithub.com%2FKasperiP%2Fstravvary%2Fblob%2Fmain%2F.env.example&project-name=stravvary&repository-name=stravvary>)

The deploy flow clones this repository to your account and prompts for the required environment variables:

| Variable               | Value                                                                                         |
| ---------------------- | --------------------------------------------------------------------------------------------- |
| `STRAVA_CLIENT_ID`     | from step 1                                                                                   |
| `STRAVA_CLIENT_SECRET` | from step 1                                                                                   |
| `STRAVA_VERIFY_TOKEN`  | any random string you invent, used for the webhook handshake and to authenticate `/api/retry` |
| `ANTHROPIC_API_KEY`    | from https://console.anthropic.com/settings/keys                                              |

<details>
<summary>Optional environment variables</summary>

| Variable             | Value                                                                                            |
| -------------------- | ------------------------------------------------------------------------------------------------ |
| `ANTHROPIC_MODEL`    | defaults to `claude-opus-5-6`; point it at e.g. `claude-sonnet-5-6` for a cheaper option         |
| `ANTHROPIC_EFFORT`   | `low`/`medium`/`high`/`xhigh`/`max`, defaults to `high`                                          |
| `STRAVA_ATHLETE_ID`  | if set, only that athlete's activities are processed                                             |
| `RUNNER_DOB`         | runner's date of birth (`YYYY-MM-DD`) for an age-based max-HR estimate; defaults to `2002-01-30` |
| `TELEGRAM_BOT_TOKEN` | Telegram bot token (from @BotFather) to also receive the summary/errors as messages              |
| `TELEGRAM_CHAT_ID`   | the chat to notify, set alongside `TELEGRAM_BOT_TOKEN`                                           |

All of them are documented in [`.env.example`](./.env.example).

</details>

<details>
<summary>Deploying with the CLI instead</summary>

```bash
npm i -g vercel   # if you don't have it
vercel deploy --prod
```

Then add the variables above in the Vercel dashboard (Project → Settings → Environment Variables) and redeploy.

</details>

### 3. Authorize your Strava account

Open `https://your-app.vercel.app` in a browser, click **Connect with Strava**, authorize, and copy the `STRAVA_REFRESH_TOKEN` it shows. Add it to the environment variables in the Vercel dashboard (Project → Settings → Environment Variables) and redeploy.

> Don't use the token shown on Strava's "My API Application" settings page: it only has `read` scope and will NOT work. The auth flow requests the scopes the app actually needs (`activity:read_all`, `activity:write`, `profile:read_all`). The last scope lets the analysis use your configured HR zones instead of an age-based estimate.

### 4. Create the webhook subscription

Clone the repository Vercel created for you, copy `.env.example` to `.env`, fill in `STRAVA_CLIENT_ID`, `STRAVA_CLIENT_SECRET`, `STRAVA_VERIFY_TOKEN` and `APP_BASE_URL`, then run:

```bash
scripts/webhook.sh          # create the subscription
scripts/webhook.sh list     # show the current subscription
scripts/webhook.sh delete <id>
```

Strava calls your endpoint with a validation GET (answered by `api/webhook.ts`) and returns a subscription `id`. Strava allows only **one** subscription per API app, so if `create` reports one already exists, `list` then `delete <id>` and retry.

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

### 5. Go for a run 🏃

Record a run and the coaching summary appears in the activity description within a few seconds.

If processing ever fails (e.g. a transient Claude API error), nothing is written to Strava. You can reprocess the activity manually with:

```
GET https://your-app.vercel.app/api/retry?id=<activityId>&token=<STRAVA_VERIFY_TOKEN>
```

It's safe to call repeatedly: the ⚙️ marker check makes an already-summarized activity a no-op, so a retry can never double-post. If Telegram notifications are configured, every failure message includes this link ready-made, so one tap retries the run.

## Example summary

<img src="./.github/summary_example.png" alt="Example of a generated Finnish coaching summary appended to a Strava activity description">
