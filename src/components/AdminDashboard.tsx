import {
  Check,
  Copy,
  KeyRound,
  LogOut,
  Plus,
  RefreshCw,
  Save,
  ShieldAlert,
  Smartphone,
  Trash2,
  Unlock,
} from 'lucide-react';
import React, { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '../lib/api';
import { fmtDate, fmtDateTime, toWesternDigits } from '../lib/format';
import type { AdminCodeRow, AuditLogRow } from '../types';

const SERVICE_KEY_FIELDS: { name: string; label: string; hint: string }[] = [
  {
    name: 'GEMINI_API_KEY',
    label: 'مفتاح Gemini',
    hint: 'محرك توليد المشاهد والتعليق الصوتي الأساسي',
  },
  {
    name: 'HF_TOKEN',
    label: 'توكن Hugging Face',
    hint: 'التحريك المجاني للراوي (SadTalker / EchoMimic) وتوليد الصور',
  },
  {
    name: 'ELEVENLABS_API_KEY',
    label: 'مفتاح ElevenLabs',
    hint: 'أصوات إضافية واستنساخ الصوت (اختياري)',
  },
  {
    name: 'REPLICATE_API_TOKEN',
    label: 'توكن Replicate',
    hint: 'تحريك SadTalker المدفوع (مسار احتياطي)',
  },
  {
    name: 'WAV2LIP_API_URL',
    label: 'رابط Wav2Lip',
    hint: 'اختياري — خادم مزامنة شفاه خارجي إن وجد',
  },
  {
    name: 'XTTS_API_URL',
    label: 'رابط خدمة XTTS (استنساخ الصوت)',
    hint: 'اختياري — رابط مساحة XTTS-v2 على Hugging Face لاستنساخ صوت المستخدم مجاناً إن لم يوجد ElevenLabs',
  },
  {
    name: 'ACTING_API_URL',
    label: 'رابط خدمة التمثيل الكامل (I2V)',
    hint: 'اختياري — رابط مساحة تحويل صورة إلى فيديو (Image-to-Video مثل Wan I2V) على Hugging Face لوضع «التمثيل الكامل» للراوي (حركة جسم وإيد وتعبيرات وجه)',
  },
];

interface AdminDashboardProps {
  onLogout: () => void;
}

interface KeyCheck {
  ok: boolean;
  status: number | null;
  reason: string;
  code: string;
  checkedAt: string;
}

// The credits field must show Western digits (0-9) only: some phones render
// or type Arabic-Indic digits, so normalize them to Latin digits on every
// change and drop any non-digit characters.
const normalizeDigits = (s: string): string =>
  toWesternDigits(s).replace(/[^0-9]/g, '');

export const AdminDashboard: React.FC<AdminDashboardProps> = ({ onLogout }) => {
  const [codes, setCodes] = useState<AdminCodeRow[]>([]);
  const [logs, setLogs] = useState<AuditLogRow[]>([]);
  const [tab, setTab] = useState<'codes' | 'logs'>('codes');
  const [label, setLabel] = useState('');
  const [expiryDays, setExpiryDays] = useState(30);
  // Kept as a string while editing so the field can be cleared completely;
  // it is parsed and validated only on submit (see handleGenerateCode).
  const [maxCredits, setMaxCredits] = useState('25');
  const [creditsError, setCreditsError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [newlyGeneratedCode, setNewlyGeneratedCode] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [keyStatus, setKeyStatus] = useState<Record<string, boolean>>({});
  const [keyInputs, setKeyInputs] = useState<Record<string, string>>({});
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [savedKey, setSavedKey] = useState<string | null>(null);
  // v1.1.5: live-test verdict per key — from the save response (immediate)
  // and from the server's remembered «آخر فحص» per key.
  const [keyChecks, setKeyChecks] = useState<Record<string, KeyCheck>>({});
  const [keyTestMsg, setKeyTestMsg] = useState<
    Record<string, { ok: boolean; text: string }>
  >({});

  const loadData = useCallback(async () => {
    try {
      const [cRes, lRes] = await Promise.all([
        apiFetch<{ codes: AdminCodeRow[] }>('/api/admin/codes'),
        apiFetch<{ logs: AuditLogRow[] }>('/api/admin/logs'),
      ]);
      setCodes(cRes.codes);
      setLogs(lRes.logs);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'تعذر تحميل بيانات الإدارة.');
    }
    try {
      const kRes = await apiFetch<{
        keys: Record<string, boolean>;
        checks?: Record<string, KeyCheck>;
      }>('/api/admin/service-keys');
      setKeyStatus(kRes.keys);
      if (kRes.checks) setKeyChecks(kRes.checks);
    } catch {
      // Keys section stays empty if the endpoint is unavailable.
    }
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const handleGenerateCode = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!label.trim()) {
      setError('اكتب اسم العميل أو المشترك أولاً.');
      return;
    }
    const creditsText = maxCredits.trim();
    const creditsNum = Number(creditsText);
    if (!creditsText || !Number.isInteger(creditsNum) || creditsNum < 1) {
      setCreditsError(
        'رصيد الفيديوهات لازم يكون رقم صحيح (1 أو أكثر) — راجع الخانة قبل التوليد.',
      );
      return;
    }
    setCreditsError(null);
    setError(null);
    setCreating(true);
    try {
      const res = await apiFetch<{
        code: { plainCode: string };
      }>('/api/admin/codes', {
        method: 'POST',
        body: JSON.stringify({
          label: label.trim(),
          expiryDays,
          maxCredits: creditsNum,
        }),
      });
      setNewlyGeneratedCode(res.code.plainCode);
      setLabel('');
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'تعذر توليد الكود.');
    } finally {
      setCreating(false);
    }
  };

  const handleUpdateCode = async (
    id: string,
    payload: {
      isActive?: boolean;
      resetDevice?: boolean;
      unlock?: boolean;
      addCredits?: number;
    },
  ) => {
    try {
      await apiFetch(`/api/admin/codes/${id}`, {
        method: 'PATCH',
        body: JSON.stringify(payload),
      });
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'فشل تحديث الكود.');
    }
  };

  const handleDeleteCode = async (id: string) => {
    try {
      await apiFetch(`/api/admin/codes/${id}`, { method: 'DELETE' });
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'فشل حذف الكود.');
    }
  };

  const handleSaveServiceKey = async (name: string) => {
    const value = (keyInputs[name] || '').trim();
    if (!value) return;
    setError(null);
    setSavingKey(name);
    setKeyTestMsg((prev) => {
      const next = { ...prev };
      delete next[name];
      return next;
    });
    try {
      const res = await apiFetch<{
        keys: Record<string, boolean>;
        checks?: Record<string, KeyCheck>;
        test?: (KeyCheck & { name: string }) | null;
      }>('/api/admin/service-keys', {
        method: 'POST',
        body: JSON.stringify({ name, value }),
      });
      setKeyStatus(res.keys);
      if (res.checks) setKeyChecks(res.checks);
      // The value is write-only: clear the field immediately after saving.
      setKeyInputs((prev) => ({ ...prev, [name]: '' }));
      setSavedKey(name);
      setTimeout(() => setSavedKey(null), 2500);
      // v1.1.5: show the LIVE test verdict right under the field.
      if (res.test) {
        setKeyTestMsg((prev) => ({
          ...prev,
          [name]: res.test!.ok
            ? { ok: true, text: 'تم الحفظ ✓ والمفتاح شغال' }
            : {
                ok: false,
                text: `تم الحفظ لكن المفتاح لا يعمل: ${res.test!.reason}`,
              },
        }));
      } else {
        setKeyTestMsg((prev) => ({
          ...prev,
          [name]: { ok: true, text: 'تم الحفظ ✓' },
        }));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'تعذر حفظ المفتاح.');
    } finally {
      setSavingKey(null);
    }
  };

  const copyCode = async () => {
    if (!newlyGeneratedCode) return;
    await navigator.clipboard.writeText(newlyGeneratedCode);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  // v1.2.10: per-row copy for codes listed in the admin table.
  const [copiedCodeId, setCopiedCodeId] = useState<string | null>(null);
  const copyRowCode = async (id: string, plain: string) => {
    try {
      await navigator.clipboard.writeText(plain);
    } catch {
      // WebView clipboard can reject without a user-gesture context:
      // fall back to a temporary textarea + execCommand.
      const ta = document.createElement('textarea');
      ta.value = plain;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand('copy');
      } catch {
        // ignore — the code stays visible for manual copying
      }
      document.body.removeChild(ta);
    }
    setCopiedCodeId(id);
    setTimeout(() => setCopiedCodeId(null), 2000);
  };

  return (
    <div className="min-h-screen overflow-x-clip bg-[#07060B] text-[#F5F3FF]">
      <header className="border-b border-white/10 bg-[#100E18]">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-4 py-4 sm:gap-6 sm:px-6">
          <div className="flex min-w-0 items-center gap-3">
            <img
              src="/assets/aistudio/file_000000007f3c8210ad2824a7f00f9e20_2d6fe531.png"
              alt="Dream Video AI"
              className="h-9 w-9 shrink-0 rounded-lg object-cover border border-amber-500/40"
            />
            <span className="min-w-0 font-display text-base font-bold leading-snug text-white sm:text-lg">
              لوحة تحكم المالك — Dream Video AI
            </span>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            <button
              type="button"
              onClick={loadData}
              className="flex min-h-[40px] items-center gap-1.5 rounded-lg border border-white/10 px-3 py-1.5 text-xs font-medium text-zinc-300 hover:bg-white/5 whitespace-nowrap"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              تحديث
            </button>
            <button
              type="button"
              onClick={onLogout}
              className="flex min-h-[40px] items-center gap-1.5 rounded-lg bg-red-500/15 border border-red-500/30 px-3 py-1.5 text-xs font-semibold text-red-200 hover:bg-red-500/25 whitespace-nowrap"
            >
              <LogOut className="h-3.5 w-3.5" />
              خروج
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto w-full max-w-6xl space-y-8 px-4 py-8 sm:px-6">
        {error && (
          <div className="rounded-xl border border-red-500/40 bg-red-950/40 px-4 py-3 text-sm text-red-200">
            {error}
          </div>
        )}

        <section className="rounded-2xl border border-white/10 bg-[#100E18] p-4 sm:p-6">
          <h2 className="font-display text-lg font-bold text-white">
            توليد كود تفعيل جديد (مستخدم واحد · جهاز واحد)
          </h2>
          <form
            onSubmit={handleGenerateCode}
            className="mt-4 grid gap-4 md:grid-cols-4 md:items-end [&>*]:min-w-0"
          >
            <div>
              <label className="block text-xs font-medium text-zinc-300">
                اسم المشترك / العميل
              </label>
              <input
                type="text"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder="مثال: أحمد مصطفى"
                className="mt-1.5 w-full min-w-0 min-h-[44px] rounded-xl border border-white/15 bg-[#07060B] px-3.5 text-sm text-white focus:border-amber-500 focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-zinc-300">
                مدة الصلاحية
              </label>
              <select
                value={expiryDays}
                onChange={(e) => setExpiryDays(Number(e.target.value))}
                className="mt-1.5 w-full min-w-0 min-h-[44px] rounded-xl border border-white/15 bg-[#07060B] px-3 text-sm text-white focus:border-amber-500 focus:outline-none"
              >
                <option value={7}>7 أيام</option>
                <option value={30}>30 يوم (شهر)</option>
                <option value={90}>90 يوم (3 شهور)</option>
                <option value={365}>365 يوم (سنة)</option>
                <option value={0}>مفتوح (بلا انتهاء)</option>
              </select>
            </div>

            <div>
              <label className="block text-xs font-medium text-zinc-300">
                رصيد الفيديوهات (عدّاد الاستخدام)
              </label>
              <input
                type="text"
                inputMode="numeric"
                pattern="[0-9]*"
                dir="ltr"
                value={maxCredits}
                onChange={(e) => {
                  setMaxCredits(normalizeDigits(e.target.value));
                  setCreditsError(null);
                }}
                placeholder="25"
                className="mt-1.5 w-full min-w-0 min-h-[44px] rounded-xl border border-white/15 bg-[#07060B] px-3.5 font-mono-num text-sm text-white focus:border-amber-500 focus:outline-none"
              />
              {creditsError && (
                <p className="mt-1.5 text-xs font-medium text-red-300">
                  {creditsError}
                </p>
              )}
            </div>

            <button
              type="submit"
              disabled={creating}
              className="flex min-h-[44px] items-center justify-center gap-2 rounded-xl bg-amber-500 px-4 py-2.5 text-sm font-bold text-black hover:bg-amber-400 disabled:opacity-50 whitespace-nowrap"
            >
              <Plus className="h-4 w-4" />
              {creating ? 'جاري التوليد...' : 'توليد كود جديد'}
            </button>
          </form>

          {newlyGeneratedCode && (
            <div className="mt-5 flex flex-wrap items-center justify-between gap-4 rounded-xl border border-amber-500/40 bg-amber-500/10 p-4">
              <div>
                <p className="text-xs font-medium text-amber-200">
                  احفظ هذا الكود وأرسله للمستخدم — لن يظهر مرة أخرى كاملاً لأسباب التشفير:
                </p>
                <p
                  dir="ltr"
                  className="mt-1 font-mono-num text-xl font-bold tracking-wider text-white [overflow-wrap:anywhere]"
                >
                  {newlyGeneratedCode}
                </p>
              </div>
              <button
                type="button"
                onClick={copyCode}
                className="flex min-h-[44px] items-center gap-2 rounded-xl bg-amber-500 px-4 py-2 text-xs font-bold text-black hover:bg-amber-400 whitespace-nowrap"
              >
                {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
                {copied ? 'تم النسخ' : 'نسخ الكود'}
              </button>
            </div>
          )}
        </section>

        <section className="rounded-2xl border border-white/10 bg-[#100E18] p-4 sm:p-6">
          <h2 className="font-display text-lg font-bold text-white">
            مفاتيح الخدمات
          </h2>
          <p className="mt-1.5 text-xs leading-relaxed text-zinc-400">
            المفاتيح تُحفظ مشفّرة على الخادم ولا تظهر مرة أخرى — تُدخل هنا مرة
            واحدة فقط، وتعمل فوراً من غير إعادة تشغيل. عند الحفظ يتم فحص
            المفتاح فوراً عند الخدمة نفسها، وتظهر لك النتيجة: شغال أو سبب
            الرفض بالحرف.
          </p>
          <div className="mt-5 space-y-4">
            {SERVICE_KEY_FIELDS.map((field) => {
              const isSet = Boolean(keyStatus[field.name]);
              const value = keyInputs[field.name] || '';
              const testMsg = keyTestMsg[field.name];
              const lastCheck = keyChecks[field.name];
              return (
                <div key={field.name} className="min-w-0">
                <div className="grid min-w-0 gap-3 md:grid-cols-[1fr_auto] md:items-end">
                  <div className="min-w-0">
                    <label className="flex min-w-0 flex-wrap items-center gap-2 text-xs font-medium text-zinc-300">
                      {field.label}
                      {isSet ? (
                        <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 border border-emerald-500/30 px-2 py-0.5 text-[11px] font-semibold text-emerald-300">
                          <Check className="h-3 w-3" />
                          مُدخل
                        </span>
                      ) : (
                        <span className="inline-flex items-center rounded-full bg-white/5 border border-white/10 px-2 py-0.5 text-[11px] font-semibold text-zinc-400">
                          غير مُدخل
                        </span>
                      )}
                      <span className="min-w-0 font-normal text-zinc-500 [overflow-wrap:anywhere]">
                        {field.hint}
                      </span>
                    </label>
                    <input
                      type="password"
                      dir="ltr"
                      autoComplete="off"
                      value={value}
                      onChange={(e) =>
                        setKeyInputs((prev) => ({
                          ...prev,
                          [field.name]: e.target.value,
                        }))
                      }
                      placeholder={
                        isSet
                          ? '•••••••••• — الصق قيمة جديدة للاستبدال'
                          : 'الصق المفتاح هنا'
                      }
                      className="mt-1.5 w-full min-w-0 min-h-[44px] rounded-xl border border-white/15 bg-[#07060B] px-3.5 font-mono-num text-sm text-white focus:border-amber-500 focus:outline-none"
                    />
                  </div>
                  <button
                    type="button"
                    disabled={!value.trim() || savingKey === field.name}
                    onClick={() => handleSaveServiceKey(field.name)}
                    className="flex min-h-[44px] items-center justify-center gap-2 rounded-xl bg-purple-600 px-5 py-2.5 text-sm font-bold text-white hover:bg-purple-500 disabled:opacity-50 whitespace-nowrap"
                  >
                    {savedKey === field.name ? (
                      <Check className="h-4 w-4" />
                    ) : (
                      <Save className="h-4 w-4" />
                    )}
                    {savingKey === field.name
                      ? 'جاري الحفظ والفحص...'
                      : savedKey === field.name
                        ? 'تم الحفظ'
                        : 'حفظ'}
                  </button>
                </div>
                {testMsg && (
                  <p
                    className={`mt-2 rounded-lg border px-3 py-2 text-xs font-semibold leading-relaxed ${
                      testMsg.ok
                        ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                        : 'border-red-500/30 bg-red-500/10 text-red-300'
                    }`}
                  >
                    {testMsg.text}
                  </p>
                )}
                {!testMsg && lastCheck && (
                  <p className="mt-2 text-[11px] leading-relaxed text-zinc-500">
                    آخر فحص:{' '}
                    {lastCheck.ok ? (
                      <span className="font-semibold text-emerald-400">
                        المفتاح شغال ✓
                      </span>
                    ) : (
                      <span className="font-semibold text-red-400">
                        المفتاح لا يعمل — {lastCheck.reason}
                      </span>
                    )}{' '}
                    • {fmtDateTime(lastCheck.checkedAt)}
                  </p>
                )}
                </div>
              );
            })}
          </div>
        </section>

        <section>
          <div className="mb-4 flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setTab('codes')}
              className={`min-h-[40px] rounded-lg px-4 py-2 text-sm font-semibold transition whitespace-nowrap ${
                tab === 'codes'
                  ? 'bg-purple-600 text-white'
                  : 'bg-[#100E18] text-zinc-400 hover:text-white'
              }`}
            >
              أكواد التفعيل ({codes.length})
            </button>
            <button
              type="button"
              onClick={() => setTab('logs')}
              className={`min-h-[40px] rounded-lg px-4 py-2 text-sm font-semibold transition whitespace-nowrap ${
                tab === 'logs'
                  ? 'bg-purple-600 text-white'
                  : 'bg-[#100E18] text-zinc-400 hover:text-white'
              }`}
            >
              سجل الدخول والأمان ({logs.length})
            </button>
          </div>

          {tab === 'codes' ? (
            <div className="overflow-x-auto rounded-2xl border border-white/10 bg-[#100E18]">
              <table className="w-full text-right text-sm">
                <thead className="border-b border-white/10 text-xs text-zinc-400">
                  <tr>
                    <th className="px-4 py-3 font-medium">المشترك</th>
                    <th className="px-4 py-3 font-medium">بداية الكود</th>
                    <th className="px-4 py-3 font-medium">الجهاز</th>
                    <th className="px-4 py-3 font-medium">الرصيد</th>
                    <th className="px-4 py-3 font-medium">الانتهاء</th>
                    <th className="px-4 py-3 font-medium">الحالة</th>
                    <th className="px-4 py-3 font-medium">تحكم فوري</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/5">
                  {codes.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="px-4 py-8 text-center text-zinc-500">
                        لا توجد أكواد بعد. ولّد أول كود من الأعلى.
                      </td>
                    </tr>
                  ) : (
                    codes.map((c) => (
                      <tr key={c.id} className="hover:bg-white/[0.02]">
                        <td className="px-4 py-3 font-medium text-white">
                          {c.label}
                        </td>
                        <td
                          dir="ltr"
                          className="px-4 py-3 font-mono-num text-xs text-purple-300 text-right"
                        >
                          {c.plain_code ? (
                            <span className="inline-flex items-center gap-1.5">
                              <span className="select-all">{c.plain_code}</span>
                              <button
                                type="button"
                                onClick={() => copyRowCode(c.id, c.plain_code!)}
                                title="نسخ الكود"
                                className="inline-flex min-h-[28px] items-center gap-1 rounded-md border border-white/10 px-2 py-0.5 text-[11px] text-zinc-200 hover:bg-white/10 whitespace-nowrap"
                              >
                                {copiedCodeId === c.id ? (
                                  <Check className="h-3.5 w-3.5 text-emerald-400" />
                                ) : (
                                  <Copy className="h-3.5 w-3.5" />
                                )}
                                {copiedCodeId === c.id ? 'اتنسخ' : 'نسخ'}
                              </button>
                            </span>
                          ) : (
                            <span>
                              {c.code_prefix}••••
                              <span className="block text-[10px] text-zinc-500" dir="rtl">
                                كود قديم — ظهر عند إنشائه فقط
                              </span>
                            </span>
                          )}
                        </td>
                        <td className="px-4 py-3 text-xs text-zinc-300">
                          {c.device_bound ? 'مربوط بجهاز' : 'بانتظار التفعيل'}
                        </td>
                        <td className="px-4 py-3 font-mono-num text-xs text-amber-300">
                          {c.max_credits - c.used_credits} / {c.max_credits}
                        </td>
                        <td className="px-4 py-3 font-mono-num text-xs text-zinc-400">
                          {c.expires_at ? fmtDate(c.expires_at) : 'مفتوح'}
                        </td>
                        <td className="px-4 py-3 text-xs">
                          {c.locked_until && new Date(c.locked_until) > new Date() ? (
                            <span className="text-red-400 font-semibold">مقفول مؤقتاً</span>
                          ) : c.is_active ? (
                            <span className="text-emerald-400 font-semibold">فعّال</span>
                          ) : (
                            <span className="text-zinc-500 font-semibold">موقوف</span>
                          )}
                        </td>
                        <td className="px-4 py-3">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() =>
                                handleUpdateCode(c.id, { isActive: !c.is_active })
                              }
                              className="min-h-[34px] rounded-lg border border-white/10 px-2.5 py-1 text-xs text-zinc-200 hover:bg-white/10 whitespace-nowrap"
                            >
                              {c.is_active ? 'إيقاف فوري' : 'تفعيل'}
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                handleUpdateCode(c.id, { resetDevice: true })
                              }
                              title="فك ربط الجهاز"
                              className="flex min-h-[34px] items-center gap-1 rounded-lg border border-white/10 px-2.5 py-1 text-xs text-purple-300 hover:bg-purple-500/15 whitespace-nowrap"
                            >
                              <Smartphone className="h-3.5 w-3.5" />
                              فك الجهاز
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                handleUpdateCode(c.id, { addCredits: 10 })
                              }
                              className="min-h-[34px] rounded-lg border border-amber-500/30 px-2.5 py-1 text-xs text-amber-300 hover:bg-amber-500/15 whitespace-nowrap"
                            >
                              +10 رصيد
                            </button>
                            {c.locked_until && (
                              <button
                                type="button"
                                onClick={() =>
                                  handleUpdateCode(c.id, { unlock: true })
                                }
                                className="flex min-h-[34px] items-center gap-1 rounded-lg border border-emerald-500/30 px-2.5 py-1 text-xs text-emerald-300 hover:bg-emerald-500/15 whitespace-nowrap"
                              >
                                <Unlock className="h-3.5 w-3.5" />
                                فك القفل
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => handleDeleteCode(c.id)}
                              className="flex min-h-[34px] min-w-[34px] items-center justify-center rounded-lg border border-red-500/20 text-red-400 hover:bg-red-500/15"
                              aria-label="حذف الكود"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="overflow-x-auto rounded-2xl border border-white/10 bg-[#100E18]">
              <table className="w-full text-right text-sm">
                <thead className="border-b border-white/10 text-xs text-zinc-400">
                  <tr>
                    <th className="px-4 py-3 font-medium">الوقت</th>
                    <th className="px-4 py-3 font-medium">النوع</th>
                    <th className="px-4 py-3 font-medium">الكود / المستخدم</th>
                    <th className="px-4 py-3 font-medium">IP</th>
                    <th className="px-4 py-3 font-medium">الحالة</th>
                    <th className="px-4 py-3 font-medium">التفاصيل</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/5">
                  {logs.map((log) => (
                    <tr key={log.id} className="hover:bg-white/[0.02]">
                      <td className="px-4 py-3 font-mono-num text-xs text-zinc-400">
                        {fmtDateTime(log.created_at)}
                      </td>
                      <td className="px-4 py-3 text-xs text-zinc-200">
                        {log.event_type === 'admin_login' ? (
                          <span className="inline-flex items-center gap-1 text-amber-300">
                            <ShieldAlert className="h-3.5 w-3.5" />
                            دخول المالك
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-purple-300">
                            <KeyRound className="h-3.5 w-3.5" />
                            دخول بكود
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-xs text-white">
                        {log.label || log.code_prefix || '—'}
                      </td>
                      <td
                        dir="ltr"
                        className="px-4 py-3 font-mono-num text-xs text-zinc-400 text-right"
                      >
                        {log.ip_address || '—'}
                      </td>
                      <td className="px-4 py-3 text-xs">
                        <span
                          className={
                            log.status === 'success'
                              ? 'text-emerald-400 font-semibold'
                              : 'text-red-400 font-semibold'
                          }
                        >
                          {log.status === 'success' ? 'ناجح' : 'مرفوض'}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-xs text-zinc-400">
                        {log.reason || 'دخول مصرح به'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </main>
    </div>
  );
};
