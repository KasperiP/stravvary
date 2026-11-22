// Telegram notifications for processed activities.
//
// On success we forward the same summary block we wrote to Strava; on failure we
// send a short error message (with a distinct hint when Strava auth is broken).
// Every message ends with the total processing time.
//
// This is entirely best-effort and OPTIONAL: if TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID
// are unset the notifier is a no-op, and neither notifier ever throws — a Telegram
// hiccup must never affect the summary that was (or wasn't) written to Strava.
//   Bot token: create a bot via @BotFather.
//   Chat id: message the bot, then read it from
//   https://api.telegram.org/bot<token>/getUpdates
//
// No new dependencies — reuses fetchWithRetry and the global fetch (Node >= 20).

import { fetchWithRetry } from './http.js';

// Telegram hard-caps a message at 4096 chars. We clamp the dynamic body well below
// that so there's headroom for the static chrome and any HTML-entity expansion.
const MAX_BODY_CHARS = 3500;

/** Notify that a summary was successfully added to an activity. Never throws. */
export async function notifySummaryAdded(params: {
  activityId: number;
  activityName: string;
  summary: string; // the composed summary block already written to Strava
  elapsedMs: number;
}): Promise<void> {
  const { activityId, activityName, summary, elapsedMs } = params;
  const name = escapeHtml(activityName || `aktiviteetti ${activityId}`);
  const text =
    `✅ <b>Yhteenveto lisätty</b> · <b>${name}</b>\n\n` +
    `${escapeHtml(clamp(summary))}\n\n` +
    `⏱️ Käsittelyaika: ${formatDuration(elapsedMs)}`;
  await sendMessage(text, [stravaButton(activityId)]);
}

/** Notify that processing an activity failed. Never throws. */
export async function notifyProcessingFailed(params: {
  activityId: number;
  error: unknown;
  isAuthError: boolean;
  elapsedMs: number;
  /** One-tap /api/retry link to reprocess this activity (omitted when unavailable). */
  retryUrl?: string | null;
}): Promise<void> {
  const { activityId, error, isAuthError, elapsedMs, retryUrl } = params;
  const detail = errorDetail(error);
  const errLine = `<code>${escapeHtml(clamp(detail))}</code>`;
  const timeLine = `⏱️ Käsittelyaika: ${formatDuration(elapsedMs)}`;

  const text = isAuthError
    ? `🔑 <b>Strava-tunnistautuminen vanhentunut</b>\n` +
      `Aktiviteettia ${activityId} ei käsitelty. Uudelleenvaltuuta osoitteessa /api/auth.\n` +
      `${errLine}\n\n${timeLine}`
    : `❌ <b>Yhteenvedon lisääminen epäonnistui</b> · aktiviteetti ${activityId}\n` +
      `${errLine}\n\n${timeLine}`;

  const buttons = [stravaButton(activityId)];
  if (retryUrl) buttons.push({ text: '🔁 Yritä uudelleen', url: retryUrl });
  await sendMessage(text, buttons);
}

// ---------------------------------------------------------------------------

/** Best-effort human-readable detail for an unknown thrown value. Never throws. */
function errorDetail(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  if (error == null) return 'tuntematon virhe';
  try {
    return JSON.stringify(error) ?? 'tuntematon virhe';
  } catch {
    return 'tuntematon virhe';
  }
}

/** An inline-keyboard URL button shown under the message. */
interface UrlButton {
  text: string;
  url: string;
}

function stravaButton(activityId: number): UrlButton {
  return { text: '🔗 Avaa Stravassa', url: activityUrl(activityId) };
}

/**
 * Send a message to the configured chat, with optional URL buttons rendered as a
 * single inline-keyboard row. No-op (with a log line) when the bot token or chat
 * id is missing, so the app runs fine without Telegram configured. Swallows every
 * error — a failed notification must never break processing.
 *
 * Telegram rejects the WHOLE message (400, e.g. BUTTON_URL_INVALID) when a button
 * URL isn't a public http(s) URL — e.g. a localhost retry link under `vercel dev`.
 * In that case we resend once without buttons, appending the links as plain text
 * so nothing is lost.
 */
async function sendMessage(
  text: string,
  buttons: UrlButton[] = [],
): Promise<void> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) {
    console.log(
      '[telegram] TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID unset — skipping notification',
    );
    return;
  }

  const post = (payload: Record<string, unknown>) =>
    fetchWithRetry(
      `https://api.telegram.org/bot${token}/sendMessage`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          parse_mode: 'HTML',
          disable_web_page_preview: true,
          ...payload,
        }),
      },
      { timeoutMs: 8_000, retries: 2 },
    );

  try {
    let resp = await post(
      buttons.length > 0
        ? { text, reply_markup: { inline_keyboard: [buttons] } }
        : { text },
    );

    if (resp.status === 400 && buttons.length > 0) {
      const body = await resp.text().catch(() => '');
      console.warn(
        `[telegram] sendMessage with buttons rejected (${body}) — resending without buttons`,
      );
      const links = buttons
        .map((b) => `<a href="${escapeHtml(b.url)}">${escapeHtml(b.text)}</a>`)
        .join(' · ');
      resp = await post({ text: `${text}\n${links}` });
    }

    if (!resp.ok) {
      const body = await resp.text().catch(() => '');
      console.warn(
        `[telegram] sendMessage failed: ${resp.status} ${resp.statusText} ${body}`,
      );
    }
  } catch (err) {
    console.warn('[telegram] Could not send notification', err);
  }
}

/** Escape the characters that are significant in Telegram HTML parse mode. */
function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Truncate (before escaping) so the assembled message stays under the limit. */
function clamp(s: string, max = MAX_BODY_CHARS): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** Human-friendly duration: "742 ms", "4.7 s", or "2 min 5 s". */
function formatDuration(ms: number): string {
  if (ms < 1_000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)} s`;
  const totalSec = Math.round(ms / 1_000);
  return `${Math.floor(totalSec / 60)} min ${totalSec % 60} s`;
}

function activityUrl(id: number): string {
  return `https://www.strava.com/activities/${id}`;
}
