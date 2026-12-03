import { useCallback, useEffect, useRef, useState } from 'react';
import { APP_VERSION, VERSION_CHECK_URL } from '../version';

interface RemoteApk {
  versionCode: number;
  versionName?: string;
  url: string;
  notes?: string;
}

interface RemoteVersion {
  version: string;
  notes?: string;
  mandatory?: boolean;
  apk?: RemoteApk;
}

/**
 * Bridge exposed by the Android wrapper (MainActivity.DvaBridge).
 * Absent in a plain browser — the APK half of the updater then simply
 * never activates and the web flow works exactly as before.
 */
interface DvaWrapperBridge {
  getVersionCode: () => number;
  getVersionName: () => string;
  startApkUpdate: (url: string) => void;
  installDownloadedApk: () => void;
  openInstallPermissionSettings: () => void;
}

declare global {
  interface Window {
    DVAWrapper?: DvaWrapperBridge;
    __dvaApkProgress?: (pct: number) => void;
    __dvaApkDownloaded?: () => void;
    __dvaApkInstallLaunched?: () => void;
    __dvaApkNeedsPermission?: () => void;
    __dvaApkError?: (message: string) => void;
  }
}

type UpdateKind = 'web' | 'apk';
type UpdatePhase =
  | 'idle'
  | 'downloading'
  | 'ready'
  | 'installing'
  | 'permission'
  | 'error';

const DOWNLOADED_KEY = 'dva_update_downloaded';
const PENDING_APK_KEY = 'dva_update_pending_apk';

interface PendingApk {
  versionCode: number;
  versionName?: string;
  url: string;
  notes?: string;
}

function wrapperBridge(): DvaWrapperBridge | null {
  try {
    return window.DVAWrapper ?? null;
  } catch {
    return null;
  }
}

function readPendingApk(): PendingApk | null {
  try {
    const raw = localStorage.getItem(PENDING_APK_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PendingApk;
    if (typeof parsed?.versionCode !== 'number' || !parsed?.url) return null;
    return parsed;
  } catch {
    return null;
  }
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
 * THE single update surface of the whole app (v1.1.8).
 *
 * The owner complained that updates arrived through TWO different
 * screens — this web dialog for content updates and the Android
 * wrapper's own native dialog for APK updates. From v1.1.8 there is
 * exactly ONE update screen: this dialog. The wrapper no longer checks
 * or prompts for anything by itself; it only exposes a bridge
 * (window.DVAWrapper) with the installed wrapper version and the
 * download/install machinery, and THIS dialog drives everything:
 *
 *   - Web update only  → the v1.1.4 flow: «حدّث الآن» downloads the new
 *     build with a byte-counted progress bar, STOPS at a ready state,
 *     and only the explicit «تثبيت التحديث الآن» tap clears the stale
 *     caches/workers and reloads into the new version.
 *   - APK update only  → the same dialog shows the APK notes; «حدّث الآن»
 *     calls DVAWrapper.startApkUpdate(url); the native side downloads
 *     into the app's private cache and streams progress back into THIS
 *     dialog's bar (__dvaApkProgress), then fires the system install
 *     screen. If the "install unknown apps" permission is missing, the
 *     explanation and the settings button also live in THIS dialog.
 *   - Both available   → the APK update wins in the same dialog (the
 *     new wrapper serves the new web build after it installs anyway).
 *   - Neither          → no dialog, ever.
 *
 * Pending updates are never lost: a downloaded web update reopens at
 * the ready step (localStorage flag + floating pill), and a downloaded
 * APK whose install was postponed reopens at its ready step too.
 * Nothing is downloaded to the phone's folders.
 */
export function UpdateChecker() {
  const [remote, setRemote] = useState<RemoteVersion | null>(null);
  const [kind, setKind] = useState<UpdateKind>('web');
  const [phase, setPhase] = useState<UpdatePhase>('idle');
  const [progress, setProgress] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [wrapperName, setWrapperName] = useState('');
  const checkingRef = useRef(false);
  // The APK currently being downloaded by the native side, remembered
  // so the completion callback can persist it as a pending update.
  const activeApkRef = useRef<PendingApk | null>(null);

  const check = useCallback(async () => {
    if (checkingRef.current) return;
    checkingRef.current = true;
    try {
      const res = await fetch(`${VERSION_CHECK_URL}?t=${Date.now()}`, {
        cache: 'no-store',
      });
      if (!res.ok) return;
      const data = (await res.json()) as RemoteVersion;
      if (!data?.version) return;

      const bridge = wrapperBridge();
      let wrapperCode = 0;
      let wrapperVerName = '';
      if (bridge) {
        try {
          wrapperCode = Number(bridge.getVersionCode()) || 0;
          wrapperVerName = String(bridge.getVersionName() || '');
        } catch {
          wrapperCode = 0;
        }
      }
      setWrapperName(wrapperVerName);

      // A pending APK flag whose version is now installed (or older
      // than the installed wrapper) is stale — drop it.
      const pending = readPendingApk();
      if (pending && wrapperCode >= pending.versionCode) {
        try {
          localStorage.removeItem(PENDING_APK_KEY);
        } catch {
          // ignore
        }
      }

      const apkAvailable = !!(
        bridge &&
        data.apk &&
        data.apk.url &&
        data.apk.versionCode > wrapperCode
      );
      const webAvailable = isNewer(data.version, APP_VERSION);

      if (apkAvailable && data.apk) {
        // APK takes precedence when both exist.
        setKind('apk');
        setRemote(data);
        // This exact APK was already downloaded in a previous session
        // and its install postponed: reopen straight at the ready step.
        const stillPending = readPendingApk();
        if (stillPending && stillPending.versionCode === data.apk.versionCode) {
          setProgress(100);
          setPhase((p) => (p === 'idle' ? 'ready' : p));
        }
        return;
      }

      if (webAvailable) {
        // Loop guard: if we already tried to INSTALL this version twice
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
        if (attempts >= 2) return;
        setKind('web');
        setRemote(data);
        // If this exact version was already downloaded in a previous
        // session and the user postponed the install, reopen straight
        // at the ready step — the pending update is not lost.
        try {
          if (localStorage.getItem(DOWNLOADED_KEY) === data.version) {
            setProgress(100);
            setPhase((p) => (p === 'idle' ? 'ready' : p));
          }
        } catch {
          // storage unavailable: the update is simply offered fresh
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

  // Native → page callbacks for the APK flow. The wrapper reports the
  // download progress and every state change here so the progress bar
  // and all messages live in THIS dialog — the wrapper shows no UI of
  // its own for updates.
  useEffect(() => {
    window.__dvaApkProgress = (pct: number) => {
      if (typeof pct === 'number' && pct >= 0) {
        setProgress(Math.min(100, Math.round(pct)));
      }
      setPhase((p) => (p === 'idle' || p === 'error' ? 'downloading' : p));
    };
    window.__dvaApkDownloaded = () => {
      setProgress(100);
      // Remember the downloaded APK as a pending update: if the owner
      // postpones the system install, the dialog reopens at the ready
      // step next time instead of the update being lost.
      const active = activeApkRef.current;
      if (active) {
        try {
          localStorage.setItem(PENDING_APK_KEY, JSON.stringify(active));
        } catch {
          // storage unavailable: the ready state still shows this session
        }
      }
      setPhase('ready');
    };
    window.__dvaApkInstallLaunched = () => {
      setPhase('installing');
    };
    window.__dvaApkNeedsPermission = () => {
      setPhase('permission');
    };
    window.__dvaApkError = (message: string) => {
      setErrorMsg(
        message || 'حصلت مشكلة أثناء تحميل التحديث. حاول مرة تانية.',
      );
      setPhase('error');
    };
    return () => {
      delete window.__dvaApkProgress;
      delete window.__dvaApkDownloaded;
      delete window.__dvaApkInstallLaunched;
      delete window.__dvaApkNeedsPermission;
      delete window.__dvaApkError;
    };
  }, []);

  // STEP 1 — download. Web: stream the new build's files with real
  // byte-counted progress, then STOP at 'ready'. APK: hand the URL to
  // the wrapper bridge; the native side downloads and reports back
  // through the callbacks above.
  const downloadUpdate = async () => {
    if (kind === 'apk') {
      const bridge = wrapperBridge();
      if (!bridge || !remote?.apk) return;
      activeApkRef.current = {
        versionCode: remote.apk.versionCode,
        versionName: remote.apk.versionName,
        url: remote.apk.url,
        notes: remote.apk.notes,
      };
      setErrorMsg('');
      setProgress(0);
      setPhase('downloading');
      try {
        bridge.startApkUpdate(remote.apk.url);
      } catch {
        setErrorMsg('تعذّر بدء تحميل التحديث. حاول مرة تانية.');
        setPhase('error');
      }
      return;
    }

    setPhase('downloading');
    setProgress(0);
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
              Math.min(99, Math.round((doneBytes / totalBytes) * 100)),
            );
          } else {
            setProgress(
              Math.min(99, Math.round((doneFiles / files.length) * 100)),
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

      // Download complete: STOP here and wait for the user's explicit
      // install tap. Remember the pending update so it survives the
      // dialog being closed and even an app restart.
      setProgress(100);
      try {
        if (remote?.version) {
          localStorage.setItem(DOWNLOADED_KEY, remote.version);
        }
      } catch {
        // storage unavailable: the ready state still shows this session
      }
      setPhase('ready');
    } catch {
      // Download failed midway: fall back to the plain reload path so the
      // user is never stuck, exactly as the pre-1.1.4 updater behaved.
      window.location.reload();
    }
  };

  // STEP 2 — the explicit install. Web: only now are the old build's
  // caches and workers dropped, then the app reloads into the new
  // version. APK: ask the wrapper to fire the system installer for the
  // already-downloaded file; its callbacks move the dialog to the
  // installing / permission / error states.
  const installUpdate = async () => {
    if (kind === 'apk') {
      const bridge = wrapperBridge();
      if (!bridge) return;
      setPhase('installing');
      try {
        bridge.installDownloadedApk();
      } catch {
        setErrorMsg('تعذّر فتح شاشة التثبيت. حاول مرة تانية.');
        setPhase('error');
      }
      return;
    }

    setPhase('installing');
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
      localStorage.removeItem(DOWNLOADED_KEY);
    } catch {
      // ignore
    }
    try {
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
      await new Promise((r) => setTimeout(r, 450));
      window.location.reload();
    } catch {
      window.location.reload();
    }
  };

  const openPermissionSettings = () => {
    const bridge = wrapperBridge();
    if (!bridge) return;
    try {
      bridge.openInstallPermissionSettings();
    } catch {
      setErrorMsg('افتح إعدادات الموبايل واسمح للتطبيق بتثبيت التطبيقات.');
      setPhase('error');
    }
  };

  if (!remote) return null;

  const mandatory = !!remote.mandatory;
  const shownVersion =
    kind === 'apk' ? remote.apk?.versionName || remote.version : remote.version;
  const currentVersion = kind === 'apk' ? wrapperName || '—' : APP_VERSION;
  const shownNotes = kind === 'apk' ? remote.apk?.notes : remote.notes;

  // Dialog closed with a downloaded update pending: keep a small
  // floating reminder so the install step is one tap away, and the
  // dialog reopens in the ready state. (Mandatory updates keep the
  // dialog itself on screen instead.)
  if (dismissed && !mandatory) {
    if (phase !== 'ready') return null;
    return (
      <button
        onClick={() => setDismissed(false)}
        dir="rtl"
        className="fixed bottom-4 left-1/2 z-[9998] -translate-x-1/2 rounded-full border border-purple-400/50 bg-[#1d0f38] px-5 py-2.5 text-sm font-bold text-white shadow-xl shadow-purple-900/60 transition hover:bg-[#27154a]"
      >
        🚀 يوجد تحديث جاهز للتثبيت — اضغط للتثبيت
      </button>
    );
  }

  return (
    <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm" dir="rtl">
      <div className="w-full max-w-sm rounded-3xl border border-purple-500/40 bg-[#150b26] p-6 text-center shadow-2xl shadow-purple-900/50">
        <div className="mb-2 text-4xl">
          {phase === 'ready' ? '✅' : phase === 'error' ? '⚠️' : '🚀'}
        </div>
        <h2 className="mb-1 text-lg font-bold text-white">
          {phase === 'ready'
            ? 'تم تحميل التحديث بنجاح'
            : phase === 'error'
              ? 'تعذّر إكمال التحديث'
              : 'يوجد تحديث جديد للبرنامج'}
        </h2>
        <p className="mb-1 text-sm text-purple-300">
          الإصدار {shownVersion} (إصدارك الحالي {currentVersion})
        </p>
        {shownNotes && phase === 'idle' && (
          <p className="mb-4 text-sm leading-relaxed text-slate-300">
            {shownNotes}
          </p>
        )}

        {phase === 'downloading' ? (
          <div className="mt-4">
            <div className="h-3 w-full overflow-hidden rounded-full bg-white/10">
              <div
                className="h-full rounded-full bg-gradient-to-l from-amber-400 via-fuchsia-500 to-purple-600 transition-all duration-500"
                style={{ width: `${progress}%` }}
              />
            </div>
            <p className="mt-2 text-sm font-semibold text-amber-300">
              جاري تحميل التحديث... {progress}%
            </p>
          </div>
        ) : phase === 'ready' ? (
          <div className="mt-4">
            <p className="mb-4 text-sm leading-relaxed text-slate-300">
              {kind === 'apk'
                ? 'التحديث جاهز. اضغط «تثبيت التحديث الآن» وستظهر لك شاشة تثبيت التحديث الرسمية.'
                : 'التحديث جاهز. اضغط «تثبيت التحديث الآن» وسيُعاد تشغيل البرنامج على الإصدار الجديد.'}
            </p>
            <div className="flex gap-3">
              <button
                onClick={() => void installUpdate()}
                className="flex-1 rounded-xl bg-gradient-to-l from-amber-500 to-purple-600 px-4 py-3 font-bold text-white transition hover:opacity-90"
              >
                تثبيت التحديث الآن
              </button>
              {!mandatory && (
                <button
                  onClick={() => setDismissed(true)}
                  className="rounded-xl border border-white/15 px-4 py-3 font-semibold text-slate-300 transition hover:bg-white/5"
                >
                  لاحقاً
                </button>
              )}
            </div>
          </div>
        ) : phase === 'installing' ? (
          <div className="mt-4">
            <div className="h-3 w-full overflow-hidden rounded-full bg-white/10">
              <div className="h-full w-full rounded-full bg-gradient-to-l from-amber-400 via-fuchsia-500 to-purple-600" />
            </div>
            <p className="mt-2 text-sm font-semibold text-amber-300">
              {kind === 'apk'
                ? 'أكمل التثبيت من شاشة تثبيت النظام التي ظهرت لك.'
                : 'جاري تثبيت التحديث...'}
            </p>
            {kind === 'apk' && (
              <button
                onClick={() => setDismissed(true)}
                className="mt-4 rounded-xl border border-white/15 px-4 py-2.5 font-semibold text-slate-300 transition hover:bg-white/5"
              >
                إغلاق
              </button>
            )}
          </div>
        ) : phase === 'permission' ? (
          <div className="mt-4">
            <p className="mb-4 text-sm leading-relaxed text-slate-300">
              علشان التحديث يتثبّت، لازم تسمح لتطبيق Dream Video AI
              بتثبيت التطبيقات من إعدادات الموبايل. اضغط «فتح الإعدادات»
              وفعّل خيار «السماح من هذا المصدر»، وبعدين ارجع هنا وهتظهر
              لك شاشة التثبيت على طول.
            </p>
            <div className="flex gap-3">
              <button
                onClick={openPermissionSettings}
                className="flex-1 rounded-xl bg-gradient-to-l from-amber-500 to-purple-600 px-4 py-3 font-bold text-white transition hover:opacity-90"
              >
                فتح الإعدادات
              </button>
              {!mandatory && (
                <button
                  onClick={() => setDismissed(true)}
                  className="rounded-xl border border-white/15 px-4 py-3 font-semibold text-slate-300 transition hover:bg-white/5"
                >
                  لاحقاً
                </button>
              )}
            </div>
          </div>
        ) : phase === 'error' ? (
          <div className="mt-4">
            <p className="mb-4 text-sm leading-relaxed text-slate-300">
              {errorMsg}
            </p>
            <div className="flex gap-3">
              <button
                onClick={() => void downloadUpdate()}
                className="flex-1 rounded-xl bg-gradient-to-l from-amber-500 to-purple-600 px-4 py-3 font-bold text-white transition hover:opacity-90"
              >
                حاول تاني
              </button>
              {!mandatory && (
                <button
                  onClick={() => setDismissed(true)}
                  className="rounded-xl border border-white/15 px-4 py-3 font-semibold text-slate-300 transition hover:bg-white/5"
                >
                  لاحقاً
                </button>
              )}
            </div>
          </div>
        ) : (
          <div className="mt-4 flex gap-3">
            <button
              onClick={() => void downloadUpdate()}
              className="flex-1 rounded-xl bg-gradient-to-l from-amber-500 to-purple-600 px-4 py-3 font-bold text-white transition hover:opacity-90"
            >
              حدّث الآن
            </button>
            {!mandatory && (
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
