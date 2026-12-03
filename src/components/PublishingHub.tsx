import {
  CalendarClock,
  CheckCircle2,
  ExternalLink,
  Link2,
  Send,
  Unlink,
} from 'lucide-react';
import React, { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '../lib/api';
import { fmtDateTime, formatDurationSec } from '../lib/format';
import type { ProjectItem, ScheduledPostItem } from '../types';

interface PublishingHubProps {
  projects: ProjectItem[];
}

export const PublishingHub: React.FC<PublishingHubProps> = ({ projects }) => {
  const completedProjects = projects.filter((p) => p.hasOutputVideo);
  const [selectedProjectId, setSelectedProjectId] = useState(
    completedProjects[0]?.id || '',
  );
  const [platform, setPlatform] = useState<'youtube' | 'tiktok'>('youtube');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [hashtags, setHashtags] = useState('#قصص_مصرية #ذكاء_اصطناعي #DreamVideoAI');
  const [publishMode, setPublishMode] = useState<'now' | 'schedule'>('schedule');
  const [scheduledAt, setScheduledAt] = useState(() => {
    const dt = new Date(Date.now() + 3600_000);
    return new Date(dt.getTime() - dt.getTimezoneOffset() * 60000)
      .toISOString()
      .slice(0, 16);
  });

  const [accounts, setAccounts] = useState<
    Array<{ platform: 'youtube' | 'tiktok'; account_name: string; updated_at: string }>
  >([]);
  const [posts, setPosts] = useState<ScheduledPostItem[]>([]);
  const [capabilities, setCapabilities] = useState<{
    youtubeConfigured: boolean;
    tiktokConfigured: boolean;
    callbacks: { youtube: string; tiktok: string };
  } | null>(null);

  const [submitting, setSubmitting] = useState(false);
  const [message, setMessage] = useState<{ type: 'ok' | 'err'; text: string } | null>(
    null,
  );

  const loadPublishingState = useCallback(async () => {
    try {
      const data = await apiFetch<{
        capabilities: {
          youtubeConfigured: boolean;
          tiktokConfigured: boolean;
          callbacks: { youtube: string; tiktok: string };
        };
        accounts: Array<{
          platform: 'youtube' | 'tiktok';
          account_name: string;
          updated_at: string;
        }>;
        posts: ScheduledPostItem[];
      }>('/api/publishing/status');
      setCapabilities(data.capabilities);
      setAccounts(data.accounts);
      setPosts(data.posts);
    } catch {
      // Ignore silent poll failure
    }
  }, []);

  useEffect(() => {
    void loadPublishingState();
  }, [loadPublishingState]);

  useEffect(() => {
    if (!selectedProjectId && completedProjects.length > 0) {
      setSelectedProjectId(completedProjects[0].id);
      setTitle(completedProjects[0].title);
    }
  }, [completedProjects, selectedProjectId]);

  useEffect(() => {
    const handleOAuthMessage = (event: MessageEvent) => {
      const origin = event.origin;
      if (!origin.endsWith('.run.app') && !origin.includes('localhost')) {
        return;
      }
      if (event.data?.type === 'OAUTH_AUTH_SUCCESS') {
        setMessage({
          type: 'ok',
          text: `تم ربط حساب ${event.data.platform === 'youtube' ? 'يوتيوب' : 'تيك توك'} بنجاح!`,
        });
        void loadPublishingState();
      }
    };
    window.addEventListener('message', handleOAuthMessage);
    return () => window.removeEventListener('message', handleOAuthMessage);
  }, [loadPublishingState]);

  const handleConnectOAuth = async (target: 'youtube' | 'tiktok') => {
    setMessage(null);
    try {
      const { url } = await apiFetch<{ url: string }>(`/api/oauth/${target}/url`);
      const popup = window.open(url, `${target}_oauth_popup`, 'width=600,height=720');
      if (!popup) {
        setMessage({
          type: 'err',
          text: 'المتصفح منع النافذة المنبثقة. اسمح بالنوافذ المنبثقة لهذا الموقع ثم أعد المحاولة.',
        });
      }
    } catch (err) {
      setMessage({
        type: 'err',
        text: err instanceof Error ? err.message : 'تعذر بدء ربط الحساب.',
      });
    }
  };

  const handleDisconnect = async (target: 'youtube' | 'tiktok') => {
    await apiFetch(`/api/oauth/${target}`, { method: 'DELETE' });
    await loadPublishingState();
  };

  const handleSubmitPublish = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedProjectId) {
      setMessage({
        type: 'err',
        text: 'جهّز فيديو واحداً على الأقل في الاستوديو قبل النشر أو الجدولة.',
      });
      return;
    }
    if (!title.trim()) {
      setMessage({ type: 'err', text: 'اكتب عنوان الفيديو.' });
      return;
    }
    setSubmitting(true);
    setMessage(null);
    try {
      if (publishMode === 'now') {
        const res = await apiFetch<{ publishedUrl: string }>(
          '/api/publishing/publish-now',
          {
            method: 'POST',
            body: JSON.stringify({
              projectId: selectedProjectId,
              platform,
              title: title.trim(),
              description: description.trim(),
              hashtags: hashtags.trim(),
            }),
          },
        );
        setMessage({
          type: 'ok',
          text: `تم رفع الفيديو بنجاح! الرابط: ${res.publishedUrl}`,
        });
      } else {
        await apiFetch('/api/publishing/schedule', {
          method: 'POST',
          body: JSON.stringify({
            projectId: selectedProjectId,
            platform,
            title: title.trim(),
            description: description.trim(),
            hashtags: hashtags.trim(),
            scheduledAt: new Date(scheduledAt).toISOString(),
          }),
        });
        setMessage({
          type: 'ok',
          text: 'تمت جدولة النشر بنجاح! سيتم الرفع تلقائياً في الموعد المحدد حتى لو أغلقت التطبيق.',
        });
      }
      await loadPublishingState();
    } catch (err) {
      setMessage({
        type: 'err',
        text: err instanceof Error ? err.message : 'فشلت عملية النشر.',
      });
    } finally {
      setSubmitting(false);
    }
  };

  const ytAccount = accounts.find((a) => a.platform === 'youtube');
  const ttAccount = accounts.find((a) => a.platform === 'tiktok');

  return (
    <div className="space-y-8">
      <section className="grid gap-4 md:grid-cols-2">
        <div className="rounded-2xl border border-white/10 bg-[#100E18] p-5">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="min-w-0">
              <h3 className="font-display text-base font-bold text-white">
                حساب يوتيوب (YouTube OAuth)
              </h3>
              <p className="mt-1 text-xs text-zinc-400 [overflow-wrap:anywhere]">
                {ytAccount
                  ? `متصل: ${ytAccount.account_name}`
                  : 'ربط رسمي آمن بدون حفظ كلمة المرور'}
              </p>
            </div>
            {ytAccount ? (
              <button
                type="button"
                onClick={() => handleDisconnect('youtube')}
                className="flex min-h-[40px] items-center gap-1.5 rounded-xl border border-red-500/30 px-3 py-1.5 text-xs font-semibold text-red-300 hover:bg-red-500/15 whitespace-nowrap"
              >
                <Unlink className="h-3.5 w-3.5" />
                فصل الحساب
              </button>
            ) : (
              <button
                type="button"
                onClick={() => handleConnectOAuth('youtube')}
                className="flex min-h-[40px] items-center gap-1.5 rounded-xl bg-red-600 px-4 py-2 text-xs font-bold text-white hover:bg-red-500 whitespace-nowrap"
              >
                <Link2 className="h-3.5 w-3.5" />
                ربط يوتيوب
              </button>
            )}
          </div>
          {capabilities && !capabilities.youtubeConfigured && (
            <p className="mt-3 text-[11px] leading-relaxed text-zinc-400">
              لتفعيل الربط الفعلي، أضف{' '}
              <span dir="ltr" className="font-mono-num text-amber-300">
                YOUTUBE_CLIENT_ID
              </span>{' '}
              و{' '}
              <span dir="ltr" className="font-mono-num text-amber-300">
                YOUTUBE_CLIENT_SECRET
              </span>{' '}
              ورابط الاسترجاع:{' '}
              <span dir="ltr" className="font-mono-num text-purple-300 break-all">
                {capabilities.callbacks.youtube}
              </span>
            </p>
          )}
        </div>

        <div className="rounded-2xl border border-white/10 bg-[#100E18] p-5">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="min-w-0">
              <h3 className="font-display text-base font-bold text-white">
                حساب تيك توك (TikTok OAuth)
              </h3>
              <p className="mt-1 text-xs text-zinc-400 [overflow-wrap:anywhere]">
                {ttAccount
                  ? `متصل: ${ttAccount.account_name}`
                  : 'ربط رسمي آمن لرفع الفيديوهات والجدولة'}
              </p>
            </div>
            {ttAccount ? (
              <button
                type="button"
                onClick={() => handleDisconnect('tiktok')}
                className="flex min-h-[40px] items-center gap-1.5 rounded-xl border border-red-500/30 px-3 py-1.5 text-xs font-semibold text-red-300 hover:bg-red-500/15 whitespace-nowrap"
              >
                <Unlink className="h-3.5 w-3.5" />
                فصل الحساب
              </button>
            ) : (
              <button
                type="button"
                onClick={() => handleConnectOAuth('tiktok')}
                className="flex min-h-[40px] items-center gap-1.5 rounded-xl bg-purple-600 px-4 py-2 text-xs font-bold text-white hover:bg-purple-500 whitespace-nowrap"
              >
                <Link2 className="h-3.5 w-3.5" />
                ربط تيك توك
              </button>
            )}
          </div>
          {capabilities && !capabilities.tiktokConfigured && (
            <p className="mt-3 text-[11px] leading-relaxed text-zinc-400">
              لتفعيل الربط الفعلي، أضف{' '}
              <span dir="ltr" className="font-mono-num text-amber-300">
                TIKTOK_CLIENT_KEY
              </span>{' '}
              و{' '}
              <span dir="ltr" className="font-mono-num text-amber-300">
                TIKTOK_CLIENT_SECRET
              </span>{' '}
              ورابط الاسترجاع:{' '}
              <span dir="ltr" className="font-mono-num text-purple-300 break-all">
                {capabilities.callbacks.tiktok}
              </span>
            </p>
          )}
        </div>
      </section>

      <section className="rounded-2xl border border-white/10 bg-[#100E18] p-6">
        <h2 className="font-display text-lg font-bold text-white">
          النشر المباشر وجدولة المنشورات التلقائية
        </h2>

        {message && (
          <div
            className={`mt-4 rounded-xl border px-4 py-3 text-sm [overflow-wrap:anywhere] ${
              message.type === 'ok'
                ? 'border-emerald-500/40 bg-emerald-950/30 text-emerald-200'
                : 'border-red-500/40 bg-red-950/30 text-red-200'
            }`}
          >
            {message.text}
          </div>
        )}

        <form onSubmit={handleSubmitPublish} className="mt-5 space-y-4">
          <div className="grid gap-4 md:grid-cols-2">
            <div>
              <label className="block text-xs font-medium text-zinc-300">
                اختر الفيديو الجاهز
              </label>
              <select
                value={selectedProjectId}
                onChange={(e) => {
                  setSelectedProjectId(e.target.value);
                  const prj = completedProjects.find((p) => p.id === e.target.value);
                  if (prj && !title) setTitle(prj.title);
                }}
                className="mt-1.5 w-full min-h-[44px] rounded-xl border border-white/15 bg-[#07060B] px-3 text-sm text-white focus:border-purple-500 focus:outline-none"
              >
                {completedProjects.length === 0 ? (
                  <option value="">لا توجد فيديوهات مكتملة بعد</option>
                ) : (
                  completedProjects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.title} (
                      {formatDurationSec(
                        p.target_duration_sec ?? p.target_duration_min * 60,
                      )}{' '}
                      · {p.aspect_ratio})
                    </option>
                  ))
                )}
              </select>
            </div>

            <div>
              <label className="block text-xs font-medium text-zinc-300">
                المنصة المستهدفة
              </label>
              <div className="mt-1.5 grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setPlatform('youtube')}
                  className={`min-h-[44px] rounded-xl border text-sm font-semibold transition ${
                    platform === 'youtube'
                      ? 'border-red-500 bg-red-600/20 text-white'
                      : 'border-white/10 bg-[#07060B] text-zinc-400'
                  }`}
                >
                  YouTube
                </button>
                <button
                  type="button"
                  onClick={() => setPlatform('tiktok')}
                  className={`min-h-[44px] rounded-xl border text-sm font-semibold transition ${
                    platform === 'tiktok'
                      ? 'border-purple-500 bg-purple-600/20 text-white'
                      : 'border-white/10 bg-[#07060B] text-zinc-400'
                  }`}
                >
                  TikTok
                </button>
              </div>
            </div>
          </div>

          <div>
            <label className="block text-xs font-medium text-zinc-300">
              عنوان الفيديو
            </label>
            <input
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="عنوان جذاب للقصة..."
              className="mt-1.5 w-full min-h-[44px] rounded-xl border border-white/15 bg-[#07060B] px-3.5 text-sm text-white focus:border-purple-500 focus:outline-none"
            />
          </div>

          <div className="grid gap-4 md:grid-cols-2">
            <div>
              <label className="block text-xs font-medium text-zinc-300">
                الوصف
              </label>
              <textarea
                rows={3}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="اكتب وصفاً مختصراً للقصة..."
                className="mt-1.5 w-full rounded-xl border border-white/15 bg-[#07060B] p-3 text-sm text-white focus:border-purple-500 focus:outline-none"
              />
            </div>

            <div className="space-y-3">
              <div>
                <label className="block text-xs font-medium text-zinc-300">
                  الهاشتاجات
                </label>
                <input
                  type="text"
                  value={hashtags}
                  onChange={(e) => setHashtags(e.target.value)}
                  className="mt-1.5 w-full min-h-[44px] rounded-xl border border-white/15 bg-[#07060B] px-3.5 text-sm text-purple-200 focus:border-purple-500 focus:outline-none"
                />
              </div>

              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setPublishMode('schedule')}
                  className={`min-h-[42px] rounded-xl border text-xs font-semibold ${
                    publishMode === 'schedule'
                      ? 'border-amber-500 bg-amber-500/15 text-amber-200'
                      : 'border-white/10 bg-[#07060B] text-zinc-400'
                  }`}
                >
                  جدولة تلقائية بالموعد
                </button>
                <button
                  type="button"
                  onClick={() => setPublishMode('now')}
                  className={`min-h-[42px] rounded-xl border text-xs font-semibold ${
                    publishMode === 'now'
                      ? 'border-purple-500 bg-purple-600/20 text-white'
                      : 'border-white/10 bg-[#07060B] text-zinc-400'
                  }`}
                >
                  رفع فوري الآن
                </button>
              </div>
            </div>
          </div>

          {publishMode === 'schedule' && (
            <div>
              <label className="block text-xs font-medium text-zinc-300">
                تاريخ وساعة النشر التلقائي (يعمل في الخلفية حتى لو التطبيق مغلق)
              </label>
              <input
                type="datetime-local"
                dir="ltr"
                value={scheduledAt}
                onChange={(e) => setScheduledAt(e.target.value)}
                className="mt-1.5 w-full max-w-xs min-h-[44px] rounded-xl border border-white/15 bg-[#07060B] px-3.5 font-mono-num text-sm text-white focus:border-amber-500 focus:outline-none"
              />
            </div>
          )}

          <button
            type="submit"
            disabled={submitting || completedProjects.length === 0}
            className="flex min-h-[48px] items-center gap-2 rounded-xl bg-gradient-to-l from-purple-600 to-amber-500 px-6 py-2.5 text-sm font-bold text-white hover:opacity-95 disabled:opacity-50"
          >
            {publishMode === 'now' ? (
              <Send className="h-4 w-4" />
            ) : (
              <CalendarClock className="h-4 w-4" />
            )}
            {submitting
              ? 'جاري التنفيذ...'
              : publishMode === 'now'
                ? 'رفع ونشر الفيديو الآن'
                : 'تأكيد جدولة النشر التلقائي'}
          </button>
        </form>
      </section>

      <section className="rounded-2xl border border-white/10 bg-[#100E18] p-6">
        <h3 className="font-display text-base font-bold text-white">
          جدول النشر والمنشورات المجدولة
        </h3>
        {posts.length === 0 ? (
          <p className="mt-4 text-sm text-zinc-500">
            لا توجد منشورات مجدولة أو مرفوعة بعد.
          </p>
        ) : (
          <div className="mt-4 overflow-x-auto">
            <table className="w-full text-right text-sm">
              <thead className="border-b border-white/10 text-xs text-zinc-400">
                <tr>
                  <th className="py-2.5 px-3 font-medium">العنوان</th>
                  <th className="py-2.5 px-3 font-medium">المنصة</th>
                  <th className="py-2.5 px-3 font-medium">الموعد</th>
                  <th className="py-2.5 px-3 font-medium">الحالة</th>
                  <th className="py-2.5 px-3 font-medium">الرابط / التفاصيل</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5">
                {posts.map((post) => (
                  <tr key={post.id}>
                    <td className="py-3 px-3 font-medium text-white">
                      {post.title}
                    </td>
                    <td className="py-3 px-3 text-xs text-zinc-300">
                      {post.platform === 'youtube' ? 'YouTube' : 'TikTok'}
                    </td>
                    <td className="py-3 px-3 font-mono-num text-xs text-zinc-400">
                      {fmtDateTime(post.scheduled_at)}
                    </td>
                    <td className="py-3 px-3 text-xs">
                      {post.status === 'published' ? (
                        <span className="inline-flex items-center gap-1 text-emerald-400 font-semibold">
                          <CheckCircle2 className="h-3.5 w-3.5" />
                          تم النشر
                        </span>
                      ) : post.status === 'failed' ? (
                        <span className="text-red-400 font-semibold">فشل</span>
                      ) : post.status === 'publishing' ? (
                        <span className="text-amber-300 font-semibold">جاري الرفع</span>
                      ) : (
                        <span className="text-purple-300 font-semibold">مجدول</span>
                      )}
                    </td>
                    <td className="py-3 px-3 text-xs">
                      {post.published_url ? (
                        <a
                          href={post.published_url}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 text-amber-300 hover:underline"
                        >
                          فتح الفيديو
                          <ExternalLink className="h-3.5 w-3.5" />
                        </a>
                      ) : (
                        <span className="text-zinc-400">
                          {post.error_message || 'بانتظار الموعد'}
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
};
