import {
  arabicErrorSummary,
  describeProviderError,
  logProviderError,
  type ProviderErrorInfo,
} from './providerErrors.ts';
import type { ServiceKeyName } from './serviceKeys.ts';

/**
 * Live key validation (v1.1.5).
 *
 * Saving a key used to mean "it is stored" — nothing verified it actually
 * WORKS, so a wrong/revoked/quota-dead Gemini key only surfaced later as a
 * generic render failure. Now every save of a testable key runs one
 * minimal REAL API call against the provider; the verdict (with the
 * sanitized upstream reason) is returned to the admin UI and remembered
 * as the key's «آخر فحص» status. Key values are never logged or returned.
 */

export interface KeyCheckResult {
  ok: boolean;
  /** HTTP status of the test call, when one was received. */
  status: number | null;
  /** Arabic summary of the failure reason (empty when ok). */
  reason: string;
  /** Sanitized upstream code, e.g. API_KEY_INVALID (empty when ok). */
  code: string;
  checkedAt: string;
}

const lastChecks = new Map<ServiceKeyName, KeyCheckResult>();

export function recordKeyCheck(name: ServiceKeyName, result: KeyCheckResult): void {
  lastChecks.set(name, result);
}

export function clearKeyCheck(name: ServiceKeyName): void {
  lastChecks.delete(name);
}

/** Last known check per key (only keys that were tested at least once). */
export function serviceKeyChecks(): Partial<Record<ServiceKeyName, KeyCheckResult>> {
  return Object.fromEntries(lastChecks.entries()) as Partial<
    Record<ServiceKeyName, KeyCheckResult>
  >;
}

const TEST_TIMEOUT_MS = 12_000;

async function runTestCall(
  scope: string,
  url: string,
  headers: Record<string, string>,
): Promise<KeyCheckResult> {
  const checkedAt = new Date().toISOString();
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
    });
    if (res.ok) {
      // Drain the body so the socket is released cleanly.
      await res.text().catch(() => '');
      return { ok: true, status: res.status, reason: '', code: '', checkedAt };
    }
    const body = await res.text().catch(() => '');
    const fromBody: ProviderErrorInfo = describeProviderError(body);
    const info: ProviderErrorInfo = {
      status: res.status,
      code:
        fromBody.code && fromBody.code !== 'NETWORK_OR_UNKNOWN'
          ? fromBody.code
          : `HTTP_${res.status}`,
      message: fromBody.message,
    };
    console.error(
      `[provider-error] key-test ${scope}: status=${info.status} code=${info.code} message=${info.message}`,
    );
    return {
      ok: false,
      status: info.status,
      reason: arabicErrorSummary(info),
      code: info.code,
      checkedAt,
    };
  } catch (err) {
    const info = logProviderError(`key-test ${scope}`, err);
    return {
      ok: false,
      status: info.status,
      reason: arabicErrorSummary(info),
      code: info.code,
      checkedAt,
    };
  }
}

/**
 * Test one key value against its provider with a minimal real call.
 * Returns null for keys that have no meaningful auth test (WAV2LIP URL).
 */
export async function testServiceKey(
  name: ServiceKeyName,
  value: string,
): Promise<KeyCheckResult | null> {
  const v = value.trim();
  if (!v) return null;
  switch (name) {
    case 'GEMINI_API_KEY':
      // Cheapest real Gemini call: list models (1 item), key via header
      // (never in the URL, so it cannot leak into logs).
      return runTestCall(
        'gemini',
        'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1',
        { 'x-goog-api-key': v },
      );
    case 'HF_TOKEN':
      return runTestCall('huggingface', 'https://huggingface.co/api/whoami-v2', {
        Authorization: `Bearer ${v}`,
      });
    case 'ELEVENLABS_API_KEY':
      return runTestCall('elevenlabs', 'https://api.elevenlabs.io/v1/user', {
        'xi-api-key': v,
      });
    case 'REPLICATE_API_TOKEN':
      return runTestCall('replicate', 'https://api.replicate.com/v1/account', {
        Authorization: `Bearer ${v}`,
      });
    case 'WAV2LIP_API_URL':
      return null;
    case 'ACTING_API_URL':
      // Same as the other Gradio Space URLs: no cheap auth probe — the
      // first real acting generation reports any problem honestly.
      return null;
    case 'XTTS_API_URL':
      // A Gradio Space URL has no cheap auth probe either — saving it
      // is accepted as-is and the first real clone synthesis reports
      // any problem honestly.
      return null;
  }
}
