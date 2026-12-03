// In-memory access token store (never saved to localStorage/sessionStorage)
let accessTokenInMemory: string | null = null;

export function setAccessToken(token: string | null) {
  accessTokenInMemory = token;
}

export function getAccessToken(): string | null {
  return accessTokenInMemory;
}

export function getDeviceFingerprint(): string {
  const storageKey = 'dv_device_id';
  try {
    let existing = window.localStorage.getItem(storageKey);
    if (!existing) {
      existing =
        typeof crypto !== 'undefined' && crypto.randomUUID
          ? crypto.randomUUID()
          : `${Date.now()}_${Math.random().toString(36).slice(2)}`;
      window.localStorage.setItem(storageKey, existing);
    }
    // Orientation-invariant screen size (min|max): rotating the phone
    // swaps screen.width/height, which used to change the fingerprint,
    // invalidate the refresh session AND trip the one-device binding —
    // the «الكود مش ثابت» bug. Portrait activations keep the exact same
    // fingerprint string as before (width was already the smaller side).
    const smallerSide = Math.min(screen.width, screen.height);
    const largerSide = Math.max(screen.width, screen.height);
    const hw = [
      navigator.language,
      smallerSide,
      largerSide,
      Intl.DateTimeFormat().resolvedOptions().timeZone,
    ].join('|');
    return `${existing}::${hw}`;
  } catch {
    return 'browser-device-fallback';
  }
}

// Refresh-token persistence (v1.1.3): the session cookie alone did not
// survive app restarts inside the Android WebView on the codespace
// domain, so the rotated refresh token is ALSO kept in localStorage
// (DOM storage is enabled in the wrapper and is never touched by the
// in-app updater, which clears only Cache Storage + service workers).
// The token remains device-bound and revocable server-side.
const REFRESH_TOKEN_KEY = 'dv_refresh_token';

export function saveRefreshToken(token: string | null | undefined): void {
  try {
    if (token) {
      window.localStorage.setItem(REFRESH_TOKEN_KEY, token);
    }
  } catch {
    // Storage unavailable: the cookie path still applies.
  }
}

export function clearRefreshToken(): void {
  try {
    window.localStorage.removeItem(REFRESH_TOKEN_KEY);
  } catch {
    // Ignore storage errors on logout.
  }
}

function getStoredRefreshToken(): string | null {
  try {
    return window.localStorage.getItem(REFRESH_TOKEN_KEY);
  } catch {
    return null;
  }
}

/**
 * Arabic network-error message (v1.2.0): a failed fetch() throws a raw
 * browser TypeError whose message is the English "Failed to fetch" —
 * the owner saw exactly that in a red banner. Every fetch in this
 * module is wrapped so a connection failure surfaces as this clear
 * Arabic sentence instead, everywhere the studio shows err.message.
 */
export const NETWORK_ERROR_MESSAGE =
  'تعذّر الاتصال بالخادم — تحقق من الإنترنت وحاول مرة أخرى';

function toFriendlyNetworkError(err: unknown): Error {
  if (err instanceof TypeError) return new Error(NETWORK_ERROR_MESSAGE);
  if (err instanceof Error && /failed to fetch|networkerror|load failed/i.test(err.message)) {
    return new Error(NETWORK_ERROR_MESSAGE);
  }
  return err instanceof Error ? err : new Error(NETWORK_ERROR_MESSAGE);
}

export async function apiFetch<T = unknown>(
  url: string,
  options: RequestInit = {},
  retryOnUnauthorized = true,
): Promise<T> {
  const headers = new Headers(options.headers || {});
  if (accessTokenInMemory) {
    headers.set('Authorization', `Bearer ${accessTokenInMemory}`);
  }
  if (!(options.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  headers.set('X-Requested-With', 'XMLHttpRequest');

  let res: Response;
  try {
    res = await fetch(url, {
      ...options,
      headers,
      credentials: 'include',
    });
  } catch (err) {
    throw toFriendlyNetworkError(err);
  }

  if (res.status === 401 && retryOnUnauthorized && !url.includes('/api/auth/')) {
    const refreshed = await tryRefreshSession();
    if (refreshed) {
      return apiFetch<T>(url, options, false);
    }
  }

  const contentType = res.headers.get('content-type') || '';
  if (!res.ok) {
    if (contentType.includes('application/json')) {
      const errJson = (await res.json()) as { error?: string };
      throw new Error(errJson.error || `خطأ في الطلب (${res.status})`);
    }
    throw new Error(`خطأ في الاتصال بالخادم (${res.status})`);
  }

  if (contentType.includes('application/json')) {
    return (await res.json()) as T;
  }
  return (await res.text()) as unknown as T;
}

export async function tryRefreshSession(): Promise<{
  role: 'user' | 'admin';
  accessToken: string;
  refreshToken?: string;
  user?: {
    id: string;
    label: string;
    maxCredits: number;
    usedCredits: number;
    remainingCredits: number;
    expiresAt: string | null;
  };
} | null> {
  try {
    const res = await fetch('/api/auth/refresh', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
      },
      credentials: 'include',
      body: JSON.stringify({
        deviceFingerprint: getDeviceFingerprint(),
        // Fallback for when the WebView dropped the session cookie:
        // the server accepts the localStorage-persisted token instead.
        refreshToken: getStoredRefreshToken(),
      }),
    });
    if (!res.ok) {
      if (res.status === 401) clearRefreshToken();
      return null;
    }
    const data = await res.json();
    if (data.accessToken) {
      setAccessToken(data.accessToken);
      // Persist the ROTATED token: the previous one is now revoked, so
      // keeping it would break the next restart's refresh.
      if (data.refreshToken) saveRefreshToken(data.refreshToken);
      return data;
    }
    return null;
  } catch {
    return null;
  }
}

export async function fetchAuthorizedBlobUrl(url: string): Promise<string> {
  const headers = new Headers();
  if (accessTokenInMemory) {
    headers.set('Authorization', `Bearer ${accessTokenInMemory}`);
  }
  let res: Response;
  try {
    res = await fetch(url, { headers, credentials: 'include' });
  } catch (err) {
    throw toFriendlyNetworkError(err);
  }
  if (!res.ok) {
    throw new Error('تعذر تحميل الملف المحمي.');
  }
  const blob = await res.blob();
  return URL.createObjectURL(blob);
}
