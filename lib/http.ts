// Small fetch wrapper: per-request timeout + retry with exponential backoff.
// Serverless functions live and die by transient network blips and upstream
// rate limits, so every outbound call goes through this.

export interface FetchRetryOptions {
    /** Abort a single attempt after this many ms. */
    timeoutMs?: number
    /** How many times to retry after the first attempt. */
    retries?: number
    /** HTTP status codes that are worth retrying. */
    retryOn?: number[]
}

const DEFAULT_RETRY_ON = [429, 500, 502, 503, 504, 529]

export async function fetchWithRetry(
    url: string,
    init: RequestInit = {},
    opts: FetchRetryOptions = {},
): Promise<Response> {
    const { timeoutMs = 10_000, retries = 2, retryOn = DEFAULT_RETRY_ON } = opts

    let lastError: unknown
    for (let attempt = 0; attempt <= retries; attempt++) {
        try {
            const resp = await fetch(url, {
                ...init,
                signal: AbortSignal.timeout(timeoutMs),
            })

            // Success, a non-retryable status, or out of attempts → return as-is
            // and let the caller decide what a non-2xx means.
            if (
                resp.ok ||
                !retryOn.includes(resp.status) ||
                attempt === retries
            ) {
                return resp
            }

            await sleep(retryAfterMs(resp) ?? backoffMs(attempt))
        } catch (error) {
            // Network error / timeout (AbortError). Retry unless we're out.
            lastError = error
            if (attempt === retries) throw error
            await sleep(backoffMs(attempt))
        }
    }

    // Unreachable: the loop either returns or throws, but keeps the types honest.
    throw lastError
}

/** Exponential backoff (1s, 2s, 4s …) capped at 8s, with a little jitter. */
function backoffMs(attempt: number): number {
    const base = Math.min(1_000 * 2 ** attempt, 8_000)
    return base + Math.floor(Math.random() * 250)
}

/** Respect a server-provided `Retry-After` header (seconds or HTTP date). */
function retryAfterMs(resp: Response): number | null {
    const header = resp.headers.get("retry-after")
    if (!header) return null

    const seconds = Number(header)
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1_000)

    const date = Date.parse(header)
    if (!Number.isNaN(date)) return Math.max(0, date - Date.now())

    return null
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
}
