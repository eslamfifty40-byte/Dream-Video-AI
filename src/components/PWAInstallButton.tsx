import { Download, Smartphone, X } from 'lucide-react';
import React, { useState } from 'react';
import { useOnlineStatus, usePWAInstall } from '../hooks/usePWAInstall';

export const PWAInstallButton: React.FC = () => {
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [showIOSGuide, setShowIOSGuide] = useState(false);

  if (isInstalled) {
    return null;
  }

  if (isInstallable) {
    return (
      <button
        type="button"
        onClick={install}
        className="flex min-h-[40px] items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-xs font-semibold text-amber-300 transition hover:bg-amber-500/20 whitespace-nowrap shrink-0"
      >
        <Download className="h-4 w-4" />
        تثبيت التطبيق
      </button>
    );
  }

  if (isIOS) {
    return (
      <>
        <button
          type="button"
          onClick={() => setShowIOSGuide(true)}
          className="flex min-h-[40px] items-center gap-2 rounded-lg border border-white/15 bg-white/5 px-3 py-1.5 text-xs font-medium text-purple-200 transition hover:bg-white/10 whitespace-nowrap shrink-0"
        >
          <Smartphone className="h-4 w-4" />
          تثبيت على آيفون
        </button>

        {showIOSGuide && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm">
            <div className="w-full max-w-sm rounded-2xl border border-purple-500/30 bg-[#100E18] p-6 shadow-2xl">
              <div className="flex items-center justify-between">
                <h3 className="text-base font-bold text-white">
                  تثبيت Dream Video AI كتطبيق
                </h3>
                <button
                  type="button"
                  onClick={() => setShowIOSGuide(false)}
                  className="flex min-h-[40px] min-w-[40px] items-center justify-center rounded-lg text-zinc-400 hover:bg-white/10 hover:text-white"
                  aria-label="إغلاق"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              <ol className="mt-4 space-y-2 text-sm text-zinc-300">
                <li>1. اضغط على زر المشاركة (Share) أسفل متصفح سفاري.</li>
                <li>2. اختر «إضافة إلى الشاشة الرئيسية» (Add to Home Screen).</li>
                <li>3. اضغط «إضافة» لفتح البرنامج كتطبيق مستقل.</li>
              </ol>
              <button
                type="button"
                onClick={() => setShowIOSGuide(false)}
                className="mt-5 w-full min-h-[44px] rounded-xl bg-purple-600 py-2.5 text-sm font-semibold text-white hover:bg-purple-500"
              >
                حسناً
              </button>
            </div>
          </div>
        )}
      </>
    );
  }

  return null;
};

export const OfflineBanner: React.FC = () => {
  const isOnline = useOnlineStatus();
  if (isOnline) return null;

  return (
    <div
      role="status"
      className="fixed bottom-20 left-4 right-4 z-50 mx-auto max-w-md rounded-xl border border-amber-500/40 bg-[#18120B]/95 px-4 py-2.5 text-xs font-medium text-amber-200 shadow-lg backdrop-blur-md md:bottom-4"
    >
      أنت الآن بدون اتصال بالإنترنت — يتم عرض البيانات المحفوظة محلياً، وسيتم استكمال المزامنة فور عودة الشبكة.
    </div>
  );
};
