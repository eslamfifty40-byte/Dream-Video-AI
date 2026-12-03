import { KeyRound, Lock, ShieldCheck, UserCheck } from 'lucide-react';
import React, { useEffect, useState } from 'react';
import {
  apiFetch,
  getDeviceFingerprint,
  saveRefreshToken,
  setAccessToken,
} from '../lib/api';
import type { UserProfile } from '../types';
import { PWAInstallButton } from './PWAInstallButton';

const LOGO_SRC = '/assets/aistudio/file_000000007f3c8210ad2824a7f00f9e20_2d6fe531.png';

interface LoginScreenProps {
  onLoginSuccess: (payload: {
    role: 'user' | 'admin';
    user?: UserProfile;
  }) => void;
}

export const LoginScreen: React.FC<LoginScreenProps> = ({ onLoginSuccess }) => {
  const [mode, setMode] = useState<'code' | 'admin'>('code');
  const [activationCode, setActivationCode] = useState('');
  const [adminPasscode, setAdminPasscode] = useState('');
  const [confirmAdminPasscode, setConfirmAdminPasscode] = useState('');
  const [requiresFirstRunAdminClaim, setRequiresFirstRunAdminClaim] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  useEffect(() => {
    apiFetch<{ adminConfigured: boolean; requiresFirstRunAdminClaim: boolean }>(
      '/api/auth/status',
    )
      .then((res) => {
        setRequiresFirstRunAdminClaim(res.requiresFirstRunAdminClaim);
      })
      .catch(() => {});
  }, []);

  const handleCodeLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSuccessMsg(null);
    if (!activationCode.trim()) {
      setError('أدخل كود التفعيل الصادر من المالك.');
      return;
    }
    setLoading(true);
    try {
      const data = await apiFetch<{
        role: 'user';
        accessToken: string;
        refreshToken?: string;
        user: UserProfile;
      }>('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({
          code: activationCode.trim(),
          deviceFingerprint: getDeviceFingerprint(),
        }),
      });
      setAccessToken(data.accessToken);
      saveRefreshToken(data.refreshToken);
      onLoginSuccess({ role: 'user', user: data.user });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'تعذر تسجيل الدخول.');
    } finally {
      setLoading(false);
    }
  };

  const handleAdminSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSuccessMsg(null);

    if (requiresFirstRunAdminClaim) {
      if (adminPasscode.trim().length < 6) {
        setError('يجب أن يكون رمز المالك 6 أحرف على الأقل.');
        return;
      }
      if (adminPasscode !== confirmAdminPasscode) {
        setError('تأكيد رمز المالك غير متطابق.');
        return;
      }
      setLoading(true);
      try {
        await apiFetch('/api/auth/admin/claim', {
          method: 'POST',
          body: JSON.stringify({ passcode: adminPasscode.trim() }),
        });
        setRequiresFirstRunAdminClaim(false);
        setSuccessMsg('تم تعيين رمز المالك وحفظه مشفراً. يمكنك الدخول الآن.');
        const loginData = await apiFetch<{
          role: 'admin';
          accessToken: string;
          refreshToken?: string;
        }>('/api/auth/admin/login', {
          method: 'POST',
          body: JSON.stringify({
            passcode: adminPasscode.trim(),
            deviceFingerprint: getDeviceFingerprint(),
          }),
        });
        setAccessToken(loginData.accessToken);
        saveRefreshToken(loginData.refreshToken);
        onLoginSuccess({ role: 'admin' });
      } catch (err) {
        setError(err instanceof Error ? err.message : 'تعذر حفظ رمز المالك.');
      } finally {
        setLoading(false);
      }
      return;
    }

    if (!adminPasscode.trim()) {
      setError('أدخل رمز المالك للدخول.');
      return;
    }
    setLoading(true);
    try {
      const data = await apiFetch<{
        role: 'admin';
        accessToken: string;
        refreshToken?: string;
      }>('/api/auth/admin/login', {
        method: 'POST',
        body: JSON.stringify({
          passcode: adminPasscode.trim(),
          deviceFingerprint: getDeviceFingerprint(),
        }),
      });
      setAccessToken(data.accessToken);
      saveRefreshToken(data.refreshToken);
      onLoginSuccess({ role: 'admin' });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'رمز المالك غير صحيح.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen overflow-x-clip bg-[#07060B] text-[#F5F3FF] flex flex-col justify-between">
      <header className="mx-auto flex w-full max-w-6xl flex-wrap items-center justify-between gap-3 px-4 py-4 sm:gap-6 sm:px-6">
        <div className="flex min-w-0 items-center gap-3">
          <img
            src={LOGO_SRC}
            alt="شعار Dream Video AI"
            className="h-10 w-10 shrink-0 rounded-xl object-cover border border-amber-500/40"
          />
          <span className="truncate font-display text-lg font-bold tracking-tight text-white">
            Dream Video AI
          </span>
        </div>
        <PWAInstallButton />
      </header>

      <main className="mx-auto grid w-full max-w-5xl items-center gap-10 px-4 py-8 sm:px-6 lg:grid-cols-2">
        <section className="flex flex-col items-center text-center lg:items-start lg:text-right">
          <div className="relative mb-6 w-56 h-56 sm:w-64 sm:h-64 rounded-3xl overflow-hidden border border-amber-500/35 shadow-[0_0_50px_rgba(147,51,234,0.28)] bg-[#100E18]">
            <img
              src={LOGO_SRC}
              alt="Dream Video AI — فيديوهات من الخيال بالذكاء الاصطناعي"
              className="h-full w-full object-cover"
            />
          </div>
          <h1 className="font-display text-3xl sm:text-4xl font-extrabold leading-tight text-white max-w-lg [text-wrap:balance]">
            Dream Video AI — فيديوهات من الخيال بالذكاء الاصطناعي
          </h1>
          <p className="mt-4 max-w-lg text-base leading-relaxed text-zinc-300">
            اصنع فيديوهات كاملة باللهجة المصرية تصل إلى 10 دقائق، بتثبيت كامل لملامح الراوي ومزامنة دقيقة للشفايف واستوديو أصوات خاص ونشر تلقائي على يوتيوب وتيك توك.
          </p>
          <div className="mt-5 flex flex-wrap items-center gap-3 text-xs text-amber-300/90">
            <span>حماية بكود تفعيل وجهاز واحد</span>
            <span aria-hidden="true">·</span>
            <span>فيديوهات 5 و7 و10 دقائق</span>
            <span aria-hidden="true">·</span>
            <span>تشفير كامل للأصوات والملفات</span>
          </div>
        </section>

        <section className="w-full rounded-2xl border border-white/10 bg-[#100E18] p-6 sm:p-8 shadow-xl">
          <div className="grid grid-cols-2 gap-1 rounded-xl bg-[#07060B] p-1 border border-white/10">
            <button
              type="button"
              onClick={() => {
                setMode('code');
                setError(null);
              }}
              className={`min-h-[44px] min-w-0 rounded-lg px-3 py-2 text-sm font-semibold transition ${
                mode === 'code'
                  ? 'bg-purple-600 text-white shadow-sm'
                  : 'text-zinc-400 hover:text-white'
              }`}
            >
              دخول بكود التفعيل
            </button>
            <button
              type="button"
              onClick={() => {
                setMode('admin');
                setError(null);
              }}
              className={`min-h-[44px] min-w-0 rounded-lg px-3 py-2 text-sm font-semibold transition ${
                mode === 'admin'
                  ? 'bg-amber-500 text-black shadow-sm'
                  : 'text-zinc-400 hover:text-white'
              }`}
            >
              لوحة المالك (الأدمن)
            </button>
          </div>

          {error && (
            <div
              role="alert"
              className="mt-5 rounded-xl border border-red-500/40 bg-red-950/40 px-4 py-3 text-sm text-red-200"
            >
              {error}
            </div>
          )}

          {successMsg && (
            <div className="mt-5 rounded-xl border border-emerald-500/40 bg-emerald-950/40 px-4 py-3 text-sm text-emerald-200">
              {successMsg}
            </div>
          )}

          {mode === 'code' ? (
            <form onSubmit={handleCodeLogin} className="mt-6 space-y-5">
              <div>
                <label
                  htmlFor="activation-code"
                  className="block text-sm font-medium text-zinc-200"
                >
                  كود التفعيل الخاص بك
                </label>
                <div className="relative mt-2">
                  <KeyRound className="pointer-events-none absolute right-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-purple-400" />
                  <input
                    id="activation-code"
                    type="text"
                    dir="ltr"
                    value={activationCode}
                    onChange={(e) => setActivationCode(e.target.value.toUpperCase())}
                    placeholder="DVA-XXXX-XXXX-XXXX"
                    className="w-full min-h-[48px] rounded-xl border border-white/15 bg-[#07060B] pr-10 pl-4 text-left font-mono-num text-base tracking-wider text-white placeholder:text-zinc-600 focus:border-purple-500 focus:outline-none"
                    autoComplete="off"
                  />
                </div>
                <p className="mt-2 text-xs text-zinc-400">
                  التسجيل المفتوح غير متاح — يرتبط الكود بمستخدم واحد وجهاز واحد فقط عند أول دخول.
                </p>
              </div>

              <button
                type="submit"
                disabled={loading}
                className="flex w-full min-h-[48px] items-center justify-center gap-2 rounded-xl bg-gradient-to-l from-purple-600 to-fuchsia-600 px-5 py-3 text-sm font-bold text-white shadow-lg shadow-purple-900/30 transition hover:from-purple-500 hover:to-fuchsia-500 disabled:opacity-50"
              >
                <UserCheck className="h-4 w-4" />
                {loading ? 'جاري التحقق من الكود والجهاز...' : 'تفعيل والدخول إلى الاستوديو'}
              </button>
            </form>
          ) : (
            <form onSubmit={handleAdminSubmit} className="mt-6 space-y-5">
              {requiresFirstRunAdminClaim ? (
                <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3.5 text-xs leading-relaxed text-amber-200">
                  أول تشغيل للبرنامج: عيّن رمز مرور المالك الآن لتأمين لوحة توليد الأكواد وسجلات الأمان.
                </div>
              ) : null}

              <div>
                <label
                  htmlFor="admin-passcode"
                  className="block text-sm font-medium text-zinc-200"
                >
                  {requiresFirstRunAdminClaim
                    ? 'أنشئ رمز المالك الجديد'
                    : 'رمز المالك (الأدمن)'}
                </label>
                <div className="relative mt-2">
                  <Lock className="pointer-events-none absolute right-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-amber-400" />
                  <input
                    id="admin-passcode"
                    type="password"
                    dir="ltr"
                    value={adminPasscode}
                    onChange={(e) => setAdminPasscode(e.target.value)}
                    placeholder="••••••••••••"
                    className="w-full min-h-[48px] rounded-xl border border-white/15 bg-[#07060B] pr-10 pl-4 text-left font-mono-num text-base text-white placeholder:text-zinc-600 focus:border-amber-500 focus:outline-none"
                  />
                </div>
              </div>

              {requiresFirstRunAdminClaim && (
                <div>
                  <label
                    htmlFor="admin-passcode-confirm"
                    className="block text-sm font-medium text-zinc-200"
                  >
                    تأكيد رمز المالك
                  </label>
                  <input
                    id="admin-passcode-confirm"
                    type="password"
                    dir="ltr"
                    value={confirmAdminPasscode}
                    onChange={(e) => setConfirmAdminPasscode(e.target.value)}
                    placeholder="••••••••••••"
                    className="mt-2 w-full min-h-[48px] rounded-xl border border-white/15 bg-[#07060B] px-4 text-left font-mono-num text-base text-white placeholder:text-zinc-600 focus:border-amber-500 focus:outline-none"
                  />
                </div>
              )}

              <button
                type="submit"
                disabled={loading}
                className="flex w-full min-h-[48px] items-center justify-center gap-2 rounded-xl bg-amber-500 px-5 py-3 text-sm font-bold text-black transition hover:bg-amber-400 disabled:opacity-50"
              >
                <ShieldCheck className="h-4 w-4" />
                {loading
                  ? 'جاري الدخول...'
                  : requiresFirstRunAdminClaim
                    ? 'حفظ رمز المالك وفتح اللوحة'
                    : 'دخول لوحة تحكم المالك'}
              </button>
            </form>
          )}
        </section>
      </main>

      <footer className="mx-auto w-full max-w-6xl px-4 py-4 text-center text-xs text-zinc-500 sm:px-6">
        Dream Video AI — جميع الملفات والأصوات مشفّرة ومحفوظة لكل مستخدم على حدة
      </footer>
    </div>
  );
};
