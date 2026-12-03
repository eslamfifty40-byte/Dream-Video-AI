/**
 * Provider-error diagnostics (v1.1.5).
 *
 * Before this module, every upstream failure (Gemini, Hugging Face,
 * ElevenLabs, Replicate, Wav2Lip) was swallowed by bare `catch {}` blocks
 * and re-thrown as a generic Arabic message — so when the owner's Gemini
 * key was rejected, neither the UI nor the server log said WHY. These
 * helpers extract a SANITIZED reason (HTTP status + short upstream code /
 * message — never the key value, never request URLs with credentials)
 * from any provider error, log the full detail server-side, and produce
 * the short Arabic summary shown to the user.
 */

export interface ProviderErrorInfo {
  /** HTTP status when known (fetch Response / genai ApiError), else null. */
  status: number | null;
  /** Short upstream code, e.g. API_KEY_INVALID / PERMISSION_DENIED / RESOURCE_EXHAUSTED. */
  code: string;
  /** Sanitized short upstream message (truncated, secrets stripped). */
  message: string;
}

const SECRET_PATTERNS: RegExp[] = [
  /AIza[0-9A-Za-z_-]{8,}/g,
  /hf_[0-9A-Za-z]{8,}/g,
  /sk_[0-9A-Za-z-]{8,}/g,
  /r8_[0-9A-Za-z]{8,}/g,
  /([?&]key=)[^&\s"']+/gi,
  /(Bearer\s+)[0-9A-Za-z._-]+/gi,
  /(xi-api-key["':\s]+)[0-9A-Za-z-]+/gi,
];

/** Strip anything that could be a credential from an upstream message. */
export function sanitizeUpstreamText(raw: string): string {
  let out = raw;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (_m, prefix: string | undefined) =>
      prefix ? `${prefix}[محذوف]` : '[محذوف]',
    );
  }
  return out.replace(/\s+/g, ' ').trim().slice(0, 220);
}

/**
 * Extract status/code/message from any thrown provider error:
 *  - @google/genai ApiError (has numeric `.status`, message often a JSON
 *    string like {"error":{"code":403,"message":"...","status":"PERMISSION_DENIED"}})
 *  - fetch Response-like objects (numeric `.status`)
 *  - plain Errors (message may embed an HTTP status or a JSON body)
 */
export function describeProviderError(err: unknown): ProviderErrorInfo {
  let status: number | null = null;
  let code = '';
  let message = '';

  const anyErr = err as
    | { status?: unknown; message?: unknown; name?: unknown }
    | null
    | undefined;

  if (anyErr && typeof anyErr.status === 'number' && Number.isFinite(anyErr.status)) {
    status = anyErr.status;
  }

  const rawMessage =
    anyErr && typeof anyErr.message === 'string'
      ? anyErr.message
      : typeof err === 'string'
        ? err
        : '';

  // Try to pull structured fields out of a JSON error body.
  const jsonStart = rawMessage.indexOf('{');
  if (jsonStart >= 0) {
    try {
      const parsed = JSON.parse(rawMessage.slice(jsonStart)) as {
        error?: { code?: unknown; status?: unknown; message?: unknown };
      };
      const e = parsed?.error;
      if (e) {
        if (typeof e.code === 'number' && status === null) status = e.code;
        if (typeof e.status === 'string' && e.status) code = e.status;
        if (typeof e.message === 'string' && e.message) message = e.message;
      }
    } catch {
      // Not JSON — fall through to plain-text handling.
    }
  }
  if (!message) message = rawMessage;

  const clean = sanitizeUpstreamText(message);
  // An explicit "API key not valid" in the message is the most actionable
  // diagnosis there is — prefer it over a generic structured status.
  if (/api key not valid/i.test(clean)) {
    code = 'API_KEY_INVALID';
  }
  if (!code) {
    // Well-known codes that appear verbatim in upstream messages.
    const known = /(API_KEY_INVALID|PERMISSION_DENIED|RESOURCE_EXHAUSTED|INVALID_ARGUMENT|UNAUTHENTICATED|NOT_FOUND|quota)/i.exec(
      clean,
    );
    if (known) {
      code = known[1].toUpperCase().replace(/\s+/g, '_');
    }
  }
  if (status === null) {
    const httpMatch = /\bHTTP\s*(\d{3})\b|\bstatus[:\s]+(\d{3})\b/i.exec(clean);
    if (httpMatch) status = Number(httpMatch[1] || httpMatch[2]);
  }
  if (!code && status !== null) code = `HTTP_${status}`;
  if (!code) {
    const name = anyErr && typeof anyErr.name === 'string' ? anyErr.name : '';
    code = name === 'TimeoutError' || /timed?\s?out|aborted/i.test(clean)
      ? 'TIMEOUT'
      : 'NETWORK_OR_UNKNOWN';
  }

  return { status, code, message: clean || code };
}

/**
 * Log the full upstream detail server-side (status + code + sanitized
 * message) and return the extracted info for building the user message.
 */
export function logProviderError(scope: string, err: unknown): ProviderErrorInfo {
  const info = describeProviderError(err);
  console.error(
    `[provider-error] ${scope}: status=${info.status ?? 'n/a'} code=${info.code} message=${info.message}`,
  );
  return info;
}

/** Short sanitized reason for embedding in a user-facing Arabic error. */
export function upstreamReasonShort(info: ProviderErrorInfo): string {
  const parts: string[] = [];
  if (info.code && !/^HTTP_\d+$/.test(info.code)) parts.push(info.code);
  if (info.status !== null) parts.push(`HTTP ${info.status}`);
  if (parts.length === 0 && info.message) parts.push(info.message.slice(0, 80));
  return parts.join(' — ');
}

/**
 * Arabic summary of WHY a key/service call failed, for the admin UI.
 * Always includes the sanitized upstream code/status so the owner (and
 * support) can act on it without guessing.
 */
export function arabicErrorSummary(info: ProviderErrorInfo): string {
  const short = upstreamReasonShort(info);
  const msg = info.message.toLowerCase();
  if (info.code === 'API_KEY_INVALID' || msg.includes('api key not valid')) {
    return `المفتاح غير صالح (${short}) — انسخ المفتاح من جديد وتأكد إنه كامل`;
  }
  if (info.status === 401 || info.code === 'UNAUTHENTICATED') {
    return `المفتاح مرفوض — غير مصرح (${short})`;
  }
  if (
    info.status === 403 ||
    info.code === 'PERMISSION_DENIED' ||
    msg.includes('permission')
  ) {
    return `المفتاح سليم لكنه بلا صلاحية للخدمة دي أو الحساب مقيّد (${short})`;
  }
  if (
    info.status === 429 ||
    info.code === 'RESOURCE_EXHAUSTED' ||
    msg.includes('quota') ||
    msg.includes('rate')
  ) {
    return `الحصة المجانية انتهت أو تم تجاوز حد الاستخدام (${short}) — حاول لاحقاً`;
  }
  if (info.status === 404 || info.code === 'NOT_FOUND') {
    return `الخدمة أو النموذج غير موجود (${short})`;
  }
  if (info.code === 'TIMEOUT') {
    return 'انتهت مهلة الاتصال بالخدمة — حاول مرة أخرى';
  }
  if (info.status === null) {
    return `تعذر الاتصال بالخدمة (${short}) — راجع اتصال الإنترنت`;
  }
  if (info.status >= 500) {
    return `عطل مؤقت عند الخدمة نفسها (${short}) — حاول لاحقاً`;
  }
  return `الخدمة رفضت الطلب (${short})`;
}
