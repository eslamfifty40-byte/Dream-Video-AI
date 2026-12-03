import {
  Bell,
  CalendarClock,
  CheckCheck,
  Clapperboard,
  LogOut,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { AdminDashboard } from './components/AdminDashboard';
import { FlowStudio } from './components/FlowStudio';
import { LoginScreen } from './components/LoginScreen';
import { OfflineBanner, PWAInstallButton } from './components/PWAInstallButton';
import { PublishingHub } from './components/PublishingHub';
import { UpdateChecker } from './components/UpdateChecker';
import { apiFetch, setAccessToken, tryRefreshSession } from './lib/api';
import type { NotificationItem, ProjectItem, UserProfile } from './types';

const LOGO_SRC = '/assets/aistudio/file_000000007f3c8210ad2824a7f00f9e20_2d6fe531.png';

export default function App() {
  const [booting, setBooting] = useState(true);
  const [role, setRole] = useState<'guest' | 'user' | 'admin'>('guest');
  const [user, setUser] = useState<UserProfile | null>(null);
  const [activeTab, setActiveTab] = useState<'studio' | 'publish' | 'notifications'>(
    'studio',
  );

  const [projects, setProjects] = useState<ProjectItem[]>([]);
  const [notifications, setNotifications] = useState<NotificationItem[]>([]);

  const loadUserWorkspace = useCallback(async () => {
    try {
      const [meRes, prjRes, notifRes] = await Promise.all([
        apiFetch<{ role: string; user?: UserProfile }>('/api/me'),
        apiFetch<{ projects: ProjectItem[] }>('/api/projects'),
        apiFetch<{ notifications: NotificationItem[] }>('/api/notifications'),
      ]);
      if (meRes.user) setUser(meRes.user);
      setProjects(prjRes.projects);
      setNotifications(notifRes.notifications);
    } catch {
      // Handled gracefully
    }
  }, []);

  useEffect(() => {
    tryRefreshSession()
      .then((res) => {
        if (res) {
          setRole(res.role);
          if (res.user) setUser(res.user);
        }
      })
      .finally(() => setBooting(false));
  }, []);

  useEffect(() => {
    if (role !== 'user') return;
    void loadUserWorkspace();
    const timer = window.setInterval(() => {
      apiFetch<{ notifications: NotificationItem[] }>('/api/notifications')
        .then((res) => setNotifications(res.notifications))
        .catch(() => {});
    }, 15000);
    return () => window.clearInterval(timer);
  }, [role, loadUserWorkspace]);

  const handleLogout = async () => {
    await apiFetch('/api/auth/logout', { method: 'POST' }).catch(() => {});
    setAccessToken(null);
    setRole('guest');
    setUser(null);
    setProjects([]);
    setNotifications([]);
  };

  const handleMarkAllRead = async () => {
    await apiFetch('/api/notifications/read-all', { method: 'POST' });
    setNotifications((prev) => prev.map((n) => ({ ...n, is_read: 1 })));
  };

  const unreadCount = notifications.filter((n) => n.is_read === 0).length;

  if (booting) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center bg-[#07060B] text-white">
        <img
          src={LOGO_SRC}
          alt="Dream Video AI"
          className="h-20 w-20 rounded-2xl border border-amber-500/40 object-cover"
        />
        <p className="mt-4 font-display text-sm font-semibold text-purple-200">
          جاري تحميل Dream Video AI...
        </p>
      </div>
    );
  }

  if (role === 'guest') {
    return (
      <>
        <LoginScreen
          onLoginSuccess={({ role: nextRole, user: nextUser }) => {
            setRole(nextRole);
            if (nextUser) setUser(nextUser);
          }}
        />
        <OfflineBanner />
        <UpdateChecker />
      </>
    );
  }

  if (role === 'admin') {
    return (
      <>
        <AdminDashboard onLogout={handleLogout} />
        <OfflineBanner />
        <UpdateChecker />
      </>
    );
  }

  return (
    <div className="min-h-screen bg-[#07060B] pb-20 text-[#F5F3FF] md:pb-8">
      <UpdateChecker />
      {/* Top Bar */}
      <header className="sticky top-0 z-30 border-b border-white/10 bg-[#07060B]/90 backdrop-blur-md">
        <div className="mx-auto flex max-w-7xl items-center justify-between gap-6 px-4 py-3 sm:px-6">
          <div className="flex items-center gap-3 whitespace-nowrap shrink-0">
            <img
              src={LOGO_SRC}
              alt="Dream Video AI"
              className="h-9 w-9 rounded-xl border border-amber-500/40 object-cover"
            />
            <span className="font-display text-base font-bold text-white sm:text-lg">
              Dream Video AI
            </span>
          </div>

          <nav className="hidden items-center gap-6 text-sm font-medium md:flex">
            <button
              type="button"
              onClick={() => setActiveTab('studio')}
              className={`whitespace-nowrap shrink-0 border-b-2 py-1 transition ${
                activeTab === 'studio'
                  ? 'border-amber-400 text-white font-bold'
                  : 'border-transparent text-zinc-400 hover:text-white'
              }`}
            >
              استوديو الفيديو
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('publish')}
              className={`whitespace-nowrap shrink-0 border-b-2 py-1 transition ${
                activeTab === 'publish'
                  ? 'border-amber-400 text-white font-bold'
                  : 'border-transparent text-zinc-400 hover:text-white'
              }`}
            >
              النشر والجدولة
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('notifications')}
              className={`whitespace-nowrap shrink-0 border-b-2 py-1 transition ${
                activeTab === 'notifications'
                  ? 'border-amber-400 text-white font-bold'
                  : 'border-transparent text-zinc-400 hover:text-white'
              }`}
            >
              الإشعارات {unreadCount > 0 ? `(${unreadCount})` : ''}
            </button>
          </nav>

          <div className="flex items-center gap-3 shrink-0">
            {user && (
              <span className="hidden font-mono-num text-xs font-semibold text-amber-300 sm:inline whitespace-nowrap">
                {user.label} · الرصيد {user.remainingCredits}/{user.maxCredits}
              </span>
            )}
            <PWAInstallButton />
            <button
              type="button"
              onClick={handleLogout}
              className="flex min-h-[40px] items-center gap-1.5 rounded-lg border border-white/15 px-3 py-1.5 text-xs font-medium text-zinc-300 hover:bg-white/10 hover:text-white whitespace-nowrap shrink-0"
            >
              <LogOut className="h-3.5 w-3.5" />
              خروج
            </button>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="mx-auto max-w-7xl px-4 py-6 sm:px-6">
        {user && (
          <div className="mb-5 flex flex-wrap items-center justify-between gap-2 text-xs text-zinc-400 sm:hidden">
            <span>المستخدم: {user.label}</span>
            <span className="font-mono-num font-semibold text-amber-300">
              الرصيد المتبقي: {user.remainingCredits} / {user.maxCredits} فيديو
            </span>
          </div>
        )}

        {activeTab === 'studio' && (
          <FlowStudio
            projects={projects}
            onProjectsChange={async () => {
              const res = await apiFetch<{ projects: ProjectItem[] }>('/api/projects');
              setProjects(res.projects);
            }}
            onCreditsRefresh={async () => {
              const me = await apiFetch<{ user?: UserProfile }>('/api/me');
              if (me.user) setUser(me.user);
            }}
          />
        )}

        {activeTab === 'publish' && <PublishingHub projects={projects} />}

        {activeTab === 'notifications' && (
          <section className="mx-auto max-w-3xl rounded-2xl border border-white/10 bg-[#100E18] p-6">
            <div className="flex items-center justify-between gap-4 border-b border-white/10 pb-4">
              <h2 className="font-display text-lg font-bold text-white">
                مركز الإشعارات والتنبيهات
              </h2>
              {unreadCount > 0 && (
                <button
                  type="button"
                  onClick={handleMarkAllRead}
                  className="flex min-h-[38px] items-center gap-1.5 rounded-lg border border-purple-500/40 px-3 py-1.5 text-xs font-semibold text-purple-200 hover:bg-purple-500/15 whitespace-nowrap"
                >
                  <CheckCheck className="h-3.5 w-3.5" />
                  تحديد الكل كمقروء
                </button>
              )}
            </div>

            {notifications.length === 0 ? (
              <p className="py-10 text-center text-sm text-zinc-500">
                لا توجد إشعارات حتى الآن. سيصلك تنبيه فور اكتمال أي فيديو أو نشر مجدول.
              </p>
            ) : (
              <div className="mt-4 space-y-3">
                {notifications.map((n) => (
                  <div
                    key={n.id}
                    className={`rounded-xl border p-4 ${
                      n.is_read
                        ? 'border-white/5 bg-[#07060B]'
                        : 'border-amber-500/35 bg-amber-500/5'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="text-sm font-bold text-white">{n.title}</h3>
                      <span className="font-mono-num text-[11px] text-zinc-500">
                        {new Date(n.created_at).toLocaleString('ar-EG')}
                      </span>
                    </div>
                    <p className="mt-1 text-xs leading-relaxed text-zinc-300">
                      {n.message}
                    </p>
                  </div>
                ))}
              </div>
            )}
          </section>
        )}
      </main>

      {/* Mobile Bottom Thumb-Zone Navigation (<= 15% height, >=44px touch targets) */}
      <nav className="fixed bottom-0 left-0 right-0 z-40 grid h-16 grid-cols-3 border-t border-white/10 bg-[#07060B]/95 backdrop-blur-md md:hidden">
        <button
          type="button"
          onClick={() => setActiveTab('studio')}
          className={`flex min-h-[44px] flex-col items-center justify-center gap-1 ${
            activeTab === 'studio' ? 'text-amber-300' : 'text-zinc-400'
          }`}
        >
          <Clapperboard className="h-5 w-5" />
          <span className="text-[11px] font-semibold">الاستوديو</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('publish')}
          className={`flex min-h-[44px] flex-col items-center justify-center gap-1 ${
            activeTab === 'publish' ? 'text-amber-300' : 'text-zinc-400'
          }`}
        >
          <CalendarClock className="h-5 w-5" />
          <span className="text-[11px] font-semibold">النشر والجدولة</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('notifications')}
          className={`relative flex min-h-[44px] flex-col items-center justify-center gap-1 ${
            activeTab === 'notifications' ? 'text-amber-300' : 'text-zinc-400'
          }`}
        >
          <Bell className="h-5 w-5" />
          <span className="text-[11px] font-semibold">
            الإشعارات{unreadCount > 0 ? ` (${unreadCount})` : ''}
          </span>
        </button>
      </nav>

      <OfflineBanner />
    </div>
  );
}
