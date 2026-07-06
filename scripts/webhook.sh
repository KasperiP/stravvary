#!/usr/bin/env bash
#
# Manage the Strava push (webhook) subscription for this app, using values from .env.
#
# Usage:
#   scripts/webhook.sh                       # create the subscription (default)
#   scripts/webhook.sh create [CALLBACK_URL] # create, optionally overriding the URL
#   scripts/webhook.sh https://app/api/webhook   # shorthand for `create <url>`
#   scripts/webhook.sh list                  # show the current subscription
#   scripts/webhook.sh delete <SUBSCRIPTION_ID>
#
# Reads from .env at the repo root (override with ENV_FILE=/path/to/.env):
#   STRAVA_CLIENT_ID       (required)
#   STRAVA_CLIENT_SECRET   (required)
#   STRAVA_VERIFY_TOKEN    (required for `create`)
#   APP_BASE_URL           (create): callback becomes $APP_BASE_URL/api/webhook
#   CALLBACK_URL           (create): full callback URL; overrides APP_BASE_URL
#
# Notes:
#   * Strava allows only ONE subscription per API app. If `create` says one already
#     exists, run `list`, then `delete <id>`, then `create` again.
#   * The callback must already be DEPLOYED and public — Strava does a GET validation
#     handshake against it (our api/webhook.ts answers it) before creating the sub.

set -euo pipefail

API="https://www.strava.com/api/v3/push_subscriptions"

# --- locate & load .env ----------------------------------------------------
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="${ENV_FILE:-$SCRIPT_DIR/../.env}"

if [[ ! -f "$ENV_FILE" ]]; then
    echo "Error: env file not found: $ENV_FILE" >&2
    echo "Create .env at the repo root (see .env.example) or set ENV_FILE=/path/to/.env" >&2
    exit 1
fi

load_env() {
    local line key val
    while IFS= read -r line || [[ -n "$line" ]]; do
        # skip blanks and full-line comments
        [[ -z "${line//[[:space:]]/}" || "${line#"${line%%[![:space:]]*}"}" == \#* ]] && continue
        line="${line#export }"
        key="${line%%=*}"
        val="${line#*=}"
        # trim whitespace around the key
        key="${key//[[:space:]]/}"
        # strip a single pair of surrounding quotes from the value
        if [[ ( "$val" == \"*\" || "$val" == \'*\' ) && ${#val} -ge 2 ]]; then
            val="${val:1:${#val}-2}"
        fi
        [[ -n "$key" ]] && export "$key=$val"
    done < "$ENV_FILE"
}
load_env

# --- helpers ---------------------------------------------------------------
require() {
    if [[ -z "${!1:-}" ]]; then
        echo "Error: $1 is not set in $ENV_FILE" >&2
        exit 1
    fi
}

pp() { if command -v jq >/dev/null 2>&1; then jq .; else cat; fi; }

resolve_callback() {
    local cb="${1:-${CALLBACK_URL:-}}"
    if [[ -z "$cb" && -n "${APP_BASE_URL:-}" ]]; then
        cb="${APP_BASE_URL%/}/api/webhook"
    fi
    printf '%s' "$cb"
}

# --- subcommands -----------------------------------------------------------
create() {
    require STRAVA_CLIENT_ID
    require STRAVA_CLIENT_SECRET
    require STRAVA_VERIFY_TOKEN

    local cb
    cb="$(resolve_callback "${1:-}")"
    if [[ -z "$cb" ]]; then
        echo "Error: no callback URL." >&2
        echo "Pass it as an argument, or set APP_BASE_URL (or CALLBACK_URL) in $ENV_FILE." >&2
        exit 1
    fi

    echo "Creating Strava webhook subscription → $cb"
    local out code body
    out="$(curl -sS -w $'\n%{http_code}' -X POST "$API" \
        -F "client_id=$STRAVA_CLIENT_ID" \
        -F "client_secret=$STRAVA_CLIENT_SECRET" \
        -F "callback_url=$cb" \
        -F "verify_token=$STRAVA_VERIFY_TOKEN")" || true
    code="${out##*$'\n'}"
    body="${out%$'\n'*}"

    printf '%s\n' "$body" | pp
    if [[ "$code" == 2* ]]; then
        echo "✓ Subscription created (HTTP $code)."
    else
        echo "✗ Create failed (HTTP ${code:-no response})." >&2
        echo "  If a subscription already exists: '$0 list' then '$0 delete <id>' and retry." >&2
        exit 1
    fi
}

list() {
    require STRAVA_CLIENT_ID
    require STRAVA_CLIENT_SECRET
    curl -sS -G "$API" \
        -d "client_id=$STRAVA_CLIENT_ID" \
        -d "client_secret=$STRAVA_CLIENT_SECRET" | pp
}

delete() {
    require STRAVA_CLIENT_ID
    require STRAVA_CLIENT_SECRET
    local id="${1:-}"
    if [[ -z "$id" ]]; then
        echo "Usage: $0 delete <subscription_id>  (get the id from '$0 list')" >&2
        exit 1
    fi
    local code
    code="$(curl -sS -o /dev/null -w '%{http_code}' -X DELETE \
        "$API/$id?client_id=$STRAVA_CLIENT_ID&client_secret=$STRAVA_CLIENT_SECRET")" || true
    if [[ "$code" == 2* ]]; then
        echo "✓ Deleted subscription $id (HTTP $code)."
    else
        echo "✗ Delete failed (HTTP ${code:-no response})." >&2
        exit 1
    fi
}

usage() { sed -n '3,23p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

# --- dispatch --------------------------------------------------------------
cmd="${1:-create}"
case "$cmd" in
    create)            shift || true; create "${1:-}" ;;
    list)              list ;;
    delete)            shift || true; delete "${1:-}" ;;
    http://*|https://*) create "$cmd" ;;
    -h | --help | help) usage ;;
    *) echo "Unknown command: $cmd" >&2; usage >&2; exit 1 ;;
esac
