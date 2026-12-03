import { useCallback, useEffect, useRef, useState } from 'react';
import { APP_VERSION, VERSION_CHECK_URL } from '../version';

interface RemoteVersion {
  version: string;
  notes?: string;
  mandatory?: boolean;
}

function isNewer(remote: string, local: string): boolean {
  const r = remote.split('.').map((n) => parseInt(n, 10) || 0);
  const l = local.split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(r.length, l.length); i++) {
    if ((r[i] || 0) > (l[i] || 0)) return true;
    if ((r[i] || 0) < (l[i] || 0)) return false;
  }
  return false;
}

/**
 * In-app update system (same pattern as the owner's other programs):
 * the app checks the version file on the owner's GitHub repo, and when
 * a newer version exists it shows an update dialog INSIDE the app with
 * a real progress bar, clears the old cached build, and reloads into
 * the new version — nothing is downloaded to the phone's folders.
 */
export function UpdateChecker() {
  const [remote, setRemote] = useState<RemoteVersion | null>(null);
  const [updating, setUpdating] = useState(false);
  const [progress, setProgress] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const checkingRef = useRef(false);

  const check = useCallback(async () => {
    if (checkingRef.current) return;
    checkingRef.current = true;
    try {
      const res = await fetch(`${VERSION_CHECK_URL}?t=${Date.now()}`, {
        cache: 'no-store',
      });
      if (res.ok) {
        const data = (await res.json()) as RemoteVersion;
        if (data?.version && isNewer(data.version, APP_VERSION)) {
          // Loop guard: if we already tried to apply THIS version twice
          // and are still running the old build (e.g. the deployment lags
          // behind version.json), stop nagging until a newer one appears —
          // an update dialog must never lock the app in a reload loop.
          let attempts = 0;
          try {
            const raw = sessionStorage.getItem('dva_update_attempts');
            if (raw) {
              const parsed = JSON.parse(raw) as {
                version: string;
                count: number;
              };
              if (parsed.version === data.version) attempts = parsed.count;
            }
          } catch {
            attempts = 0;
          }
          if (attempts < 2) {
            setRemote(data);
          }
        }
      }
    } catch {
      // Offline or repo unreachable: stay silent, try again later.
    } finally {
      checkingRef.current = false;
    }
  }, []);

  useEffect(() => {
    void check();
    const id = setInterval(() => void check(), 30 * 60 * 1000);
    return () => clearInterval(id);
  }, [check]);

  const applyUpdate = async () => {
    setUpdating(true);
    setProgress(0);
    try {
      const raw = sessionStorage.getItem('dva_update_attempts');
      let count = 0;
      if (raw) {
        const parsed = JSON.parse(raw) as { version: string; count: number };
        if (parsed.version === remote?.version) count = parsed.count;
      }
      sessionStorage.setItem(
        'dva_update_attempts',
        JSON.stringify({ version: remote?.version, count: count + 1 }),
      );
    } catch {
      // sessionStorage unavailable: proceed without the loop guard record.
    }
    try {
      // REAL download with REAL progress (like the owner's Android apps):
      // fetch the fresh index.html, discover the new build's asset files,
      // then stream-download every one of them while counting bytes, so
      // the bar only reaches 100% when the new version is fully in.
      const bust = `__update=${Date.now()}`;
      const indexRes = await fetch(`/?${bust}`, { cache: 'no-store' });
      const html = await indexRes.text();
      const assetUrls = new Set<string>();
      for (const m of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
        const u = m[1];
        if (u && !u.startsWith('data:') && !u.startsWith('http')) {
          assetUrls.add(u);
        }
      }
      const files = [...assetUrls];
      let totalBytes = 0;
      let doneBytes = 0;
      let doneFiles = 0;

      const download = async (url: string) => {
        const res = await fetch(
          `${url}${url.includes('?') ? '&' : '?'}${bust}`,
          { cache: 'no-store' },
        );
        const len = Number(res.headers.get('content-length') || 0);
        if (!res.body) {
          await res.arrayBuffer();
          doneFiles += 1;
          return;
        }
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          doneBytes += value?.length || 0;
          if (totalBytes > 0) {
            setProgress(
              Math.min(97, Math.round((doneBytes / totalBytes) * 100)),
            );
          } else {
            setProgress(
              Math.min(97, Math.round((doneFiles / files.length) * 100)),
            );
          }
        }
        doneFiles += 1;
      };

      // First pass learns sizes when the server provides them.
      await Promise.all(
        files.map(async (url) => {
          try {
            const head = await fetch(url, {
              method: 'HEAD',
              cache: 'no-store',
            });
            totalBytes += Number(head.headers.get('content-length') || 0);
          } catch {
            // size unknown for this file; progress falls back to file count
          }
        }),
      );
      for (const url of files) {
        await download(url);
      }

      // Download complete: drop the old build's caches and workers, then
      // reload straight into the new version.
      // INVARIANT (v1.1.3): only Cache Storage and service-worker
      // registrations are cleared here. localStorage (device id +
      // persisted refresh token) and cookies are NEVER touched, so the
      // activation login survives every in-app update.
      if ('caches' in window) {
        const keys = await caches.keys();
        await Promise.all(keys.map((k) => caches.delete(k)));
      }
      if ('serviceWorker' in navigator) {
        const regs = await navigator.serviceWorker.getRegistrations();
        await Promise.all(regs.map((r) => r.unregister().catch(() => undefined)));
      }
      setProgress(100);
      await new Promise((r) => setTimeout(r, 450));
      window.location.reload();
    } catch {
      window.location.reload();
    }
  };

  if (!remote || (dismissed && !remote.mandatory)) return null;

  return (
    <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm" dir="rtl">
      <div className="w-full max-w-sm rounded-3xl border border-purple-500/40 bg-[#150b26] p-6 text-center shadow-2xl shadow-purple-900/50">
        <div className="mb-2 text-4xl">🚀</div>
        <h2 className="mb-1 text-lg font-bold text-white">
          يوجد تحديث جديد للبرنامج
        </h2>
        <p className="mb-1 text-sm text-purple-300">
          الإصدار {remote.version} (إصدارك الحالي {APP_VERSION})
        </p>
        {remote.notes && (
          <p className="mb-4 text-sm leading-relaxed text-slate-300">
            {remote.notes}
          </p>
        )}

        {updating ? (
          <div className="mt-4">
            <div className="h-3 w-full overflow-hidden rounded-full bg-white/10">
              <div
                className="h-full rounded-full bg-gradient-to-l from-amber-400 via-fuchsia-500 to-purple-600 transition-all duration-500"
                style={{ width: `${progress}%` }}
              />
            </div>
            <p className="mt-2 text-sm font-semibold text-amber-300">
              جاري التحديث... {progress}%
            </p>
          </div>
        ) : (
          <div className="mt-4 flex gap-3">
            <button
              onClick={() => void applyUpdate()}
              className="flex-1 rounded-xl bg-gradient-to-l from-amber-500 to-purple-600 px-4 py-3 font-bold text-white transition hover:opacity-90"
            >
              حدّث الآن
            </button>
            {!remote.mandatory && (
              <button
                onClick={() => setDismissed(true)}
                className="rounded-xl border border-white/15 px-4 py-3 font-semibold text-slate-300 transition hover:bg-white/5"
              >
                لاحقاً
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
