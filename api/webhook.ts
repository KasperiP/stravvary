import { waitUntil } from '@vercel/functions';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { processActivity } from '../lib/process.js';
import { buildRetryUrl } from '../lib/retry-url.js';
import { StravaAuthError } from '../lib/strava.js';
import { notifyProcessingFailed } from '../lib/telegram.js';

interface StravaWebhookEvent {
  object_type?: string;
  aspect_type?: string;
  object_id?: number;
  owner_id?: number;
}

export default function handler(req: VercelRequest, res: VercelResponse): void {
  // --- 1. Subscription validation handshake (Strava sends a GET once) ---
  if (req.method === 'GET') {
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];

    if (mode === 'subscribe' && token === process.env.STRAVA_VERIFY_TOKEN) {
      res.status(200).json({ 'hub.challenge': challenge });
      return;
    }
    res.status(403).json({ error: 'verify token mismatch' });
    return;
  }

  // --- 2. Webhook events (POST) ---
  if (req.method === 'POST') {
    const event = parseEvent(req.body);

    // Only handle newly created activities.
    // IMPORTANT: ignoring "update" events prevents an infinite loop, because
    // writing the description back to Strava triggers another webhook event.
    const shouldProcess =
      event?.object_type === 'activity' &&
      event?.aspect_type === 'create' &&
      typeof event.object_id === 'number' &&
      ownedByConfiguredAthlete(event);

    // Ack immediately (Strava requires a 2xx within 2 seconds), then keep
    // working in the background via waitUntil.
    res.status(200).json({ received: true });

    if (shouldProcess) {
      const activityId = event.object_id as number;
      const startedAt = Date.now();
      waitUntil(
        processActivity(activityId, startedAt).catch(async (err: unknown) => {
          const isAuthError = err instanceof StravaAuthError;
          if (isAuthError) {
            console.error(
              `[webhook] Auth is broken — activity ${activityId} skipped. ` +
                `Re-authorize at /api/auth. ${err.message}`,
            );
          } else {
            console.error(
              `[webhook] Failed to process activity ${activityId}`,
              err,
            );
          }
          await notifyProcessingFailed({
            activityId,
            error: err,
            isAuthError,
            elapsedMs: Date.now() - startedAt,
            retryUrl: buildRetryUrl(req.headers.host, activityId),
          });
        }),
      );
    }
    return;
  }

  res.status(405).json({ error: 'method not allowed' });
}

// ---------------------------------------------------------------------------

/** Vercel usually parses JSON bodies for us, but be defensive about strings. */
function parseEvent(body: unknown): StravaWebhookEvent | null {
  if (body && typeof body === 'object') return body;
  if (typeof body === 'string') {
    try {
      return JSON.parse(body) as StravaWebhookEvent;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * One Strava app subscription receives events for every athlete who authorized
 * it. For a personal app, optionally pin to a single athlete via STRAVA_ATHLETE_ID;
 * if it's unset we accept everything (original behavior).
 */
function ownedByConfiguredAthlete(event: StravaWebhookEvent): boolean {
  const configured = process.env.STRAVA_ATHLETE_ID;
  if (!configured) return true;
  return String(event.owner_id) === configured;
}
