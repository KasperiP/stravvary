// Builds the one-tap /api/retry link included in Telegram failure messages.
//
// The link authenticates with STRAVA_VERIFY_TOKEN (the same secret Strava echoes
// back in the subscription handshake) so no extra env var is needed. Returns
// null when the token or host is unavailable — the notification then simply
// omits the retry button.

export function buildRetryUrl(
  host: string | undefined,
  activityId: number,
): string | null {
  const token = process.env.STRAVA_VERIFY_TOKEN;
  if (!token || !host) return null;
  return (
    `https://${host}/api/retry` +
    `?id=${encodeURIComponent(activityId)}&token=${encodeURIComponent(token)}`
  );
}
