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
    const hw = [
      navigator.language,
      screen.width,
      screen.height,
      Intl.DateTimeFormat().resolvedOptions().timeZone,
    ].join('|');
    return `${existing}::${hw}`;
  } catch {
    return 'browser-device-fallback';
  }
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

  const res = await fetch(url, {
    ...options,
    headers,
    credentials: 'include',
  });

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
      body: JSON.stringify({ deviceFingerprint: getDeviceFingerprint() }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (data.accessToken) {
      setAccessToken(data.accessToken);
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
  const res = await fetch(url, { headers, credentials: 'include' });
  if (!res.ok) {
    throw new Error('تعذر تحميل الملف المحمي.');
  }
  const blob = await res.blob();
  return URL.createObjectURL(blob);
}
