/**
 * Gemini resilience (v1.1.6).
 *
 * The owner's key was valid but story generation died on a single
 * transient Google `503 UNAVAILABLE` ("model overloaded"). One momentary
 * overload must not kill the user's flow, so every Gemini call in the
 * hot paths goes through:
 *
 *  1. `withGeminiRetry` — automatic retries with growing backoff, ONLY
 *     for transient failures (503 UNAVAILABLE, 429 RESOURCE_EXHAUSTED,
 *     500/502/504, network errors and timeouts). Non-transient failures
 *     (400 API_KEY_INVALID, 403 PERMISSION_DENIED, 404 NOT_FOUND) are
 *     rethrown immediately — retrying them would just waste time.
 *     A server-provided Retry-After / retryDelay is honored (capped).
 *
 *  2. A text-model fallback chain (v1.1.7: DISCOVERED per key via
 *     ListModels — see getTextModelChain in geminiModels.ts; the
 *     v1.1.6 static chain was retired by Google for new keys): if one
 *     model stays overloaded after its retries — or does not exist
 *     (404) — the next Gemini text model is tried. The story is still
 *     100% Gemini-generated; there is deliberately NO local content
 *     fallback (that was the v1.1.2 garbage-video bug).
 *
 * Every failed attempt is logged via the v1.1.5 [provider-error]
 * machinery; the terminal failure is left for the caller to log/throw
 * so it is never double-logged.
 */
import {
  describeProviderError,
  logProviderError,
  type ProviderErrorInfo,
} from './providerErrors.ts';

/** Backoff ladder between attempts (ms): ~2s, 5s, 10s, 20s. */
export const GEMINI_BACKOFF_MS: readonly number[] = [2000, 5000, 10000, 20000];

/** Never let a server-provided Retry-After stall a request beyond this. */
const MAX_RETRY_DELAY_MS = 60_000;

const TRANSIENT_STATUSES = new Set([429, 500, 502, 503, 504]);
const TRANSIENT_CODES = new Set([
  'RESOURCE_EXHAUSTED',
  'UNAVAILABLE',
  'INTERNAL',
  'DEADLINE_EXCEEDED',
  'TIMEOUT',
  // describeProviderError buckets headerless network/fetch failures and
  // SDK-level errors (no HTTP status at all) under this code — for a
  // generateContent call those are connection problems, i.e. transient.
  'NETWORK_OR_UNKNOWN',
]);

/** True when the failure is worth retrying (Google overload / quota / network). */
export function isTransientGeminiError(err: unknown): boolean {
  const info = describeProviderError(err);
  if (info.status !== null && TRANSIENT_STATUSES.has(info.status)) return true;
  if (TRANSIENT_CODES.has(info.code)) return true;
  // No HTTP status at all → connection-level failure (DNS, reset, abort).
  if (info.status === null) return true;
  return false;
}

/** True when the model itself does not exist for this API/key (404). */
export function isModelNotFoundError(err: unknown): boolean {
  const info = describeProviderError(err);
  return info.status === 404 || info.code === 'NOT_FOUND';
}

/**
 * Best-effort extraction of a server-requested retry delay:
 *  - a `Retry-After` header on the error (Headers instance or record),
 *  - Google's quota RetryInfo (`"retryDelay": "47s"`) inside the message,
 *  - the plain-text "Please retry in 47.32s" hint in 429 messages.
 * Returns milliseconds, or null when the server gave no hint.
 */
export function parseRetryAfterMs(err: unknown): number | null {
  const anyErr = err as
    | { headers?: unknown; message?: unknown }
    | null
    | undefined;

  const headers = anyErr?.headers as
    | { get?: (name: string) => string | null }
    | Record<string, string>
    | undefined;
  let headerVal: string | null = null;
  if (headers) {
    if (typeof headers.get === 'function') {
      try {
        headerVal = headers.get('retry-after');
      } catch {
        headerVal = null;
      }
    } else if (typeof headers === 'object') {
      const record = headers as Record<string, string>;
      headerVal = record['retry-after'] ?? record['Retry-After'] ?? null;
    }
  }
  if (headerVal) {
    const seconds = Number(headerVal);
    if (Number.isFinite(seconds) && seconds > 0) return seconds * 1000;
    const dateMs = Date.parse(headerVal);
    if (Number.isFinite(dateMs)) {
      const delta = dateMs - Date.now();
      if (delta > 0) return delta;
    }
  }

  const message =
    anyErr && typeof anyErr.message === 'string' ? anyErr.message : '';
  const delayMatch =
    /"retryDelay"\s*:\s*"([\d.]+)s"/.exec(message) ||
    /retry in ([\d.]+)\s*s/i.exec(message);
  if (delayMatch) {
    const ms = Number(delayMatch[1]) * 1000;
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  return null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface GeminiRetryOptions {
  /** Total attempts including the first one. Default 4. */
  maxAttempts?: number;
  /**
   * Absolute epoch-ms deadline (v1.2.0): a retry whose sleep would cross
   * the deadline is NOT taken — the terminal error is thrown instead.
   * Callers walking a whole model chain pass one shared deadline so a
   * single generation can never hang for many minutes on Retry-After
   * sleeps (the 2026-12-03 live log burned minutes on 60s quota waits).
   */
  deadlineMs?: number;
  /**
   * Cap applied to a server-provided Retry-After (v1.2.0). Default is
   * the historical 60s; chain walkers pass a small cap (~10s) so one
   * quota-dead model cannot stall the whole walk — the model is cooled
   * down by the chain hygiene layer instead and the next model is tried.
   */
  maxRetryAfterMs?: number;
}

/**
 * Run `fn` retrying ONLY transient Gemini failures with growing backoff
 * (2s → 5s → 10s → 20s, honoring Retry-After up to the configured cap).
 *
 * Intermediate failures are logged via [provider-error] with the
 * attempt number; the terminal failure (non-transient, or attempts
 * exhausted, or the next sleep would cross `deadlineMs`) is rethrown
 * WITHOUT logging so the caller logs it once and builds the
 * user-facing error.
 */
export async function withGeminiRetry<T>(
  scope: string,
  fn: () => Promise<T>,
  opts?: GeminiRetryOptions,
): Promise<T> {
  const maxAttempts = Math.max(1, opts?.maxAttempts ?? 4);
  const retryAfterCap = Math.max(
    0,
    opts?.maxRetryAfterMs ?? MAX_RETRY_DELAY_MS,
  );
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt >= maxAttempts || !isTransientGeminiError(err)) {
        throw err;
      }
      const info: ProviderErrorInfo = logProviderError(
        `${scope} — attempt ${attempt}/${maxAttempts}`,
        err,
      );
      const backoff =
        GEMINI_BACKOFF_MS[Math.min(attempt - 1, GEMINI_BACKOFF_MS.length - 1)];
      const retryAfter = parseRetryAfterMs(err);
      const retryAfterCapped =
        retryAfter === null ? null : Math.min(retryAfter, retryAfterCap);
      const delay = Math.min(
        MAX_RETRY_DELAY_MS,
        Math.max(backoff, retryAfterCapped ?? 0),
      );
      if (opts?.deadlineMs && Date.now() + delay > opts.deadlineMs) {
        console.log(
          `[gemini-retry] ${scope}: transient failure (${info.code}${info.status ? ` HTTP ${info.status}` : ''}) — NOT retrying: the ${Math.round(delay / 1000)}s wait would cross the chain-walk deadline`,
        );
        throw err;
      }
      console.log(
        `[gemini-retry] ${scope}: transient failure (${info.code}${info.status ? ` HTTP ${info.status}` : ''}) — retry ${attempt + 1}/${maxAttempts} in ${Math.round(delay / 1000)}s`,
      );
      await sleep(delay);
    }
  }
  // Unreachable (the loop always returns or throws), but keeps TS happy.
  throw lastErr;
}
