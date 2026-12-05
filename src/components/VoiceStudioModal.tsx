import { Mic, Square, Upload, Volume2, X } from 'lucide-react';
import React, { useEffect, useRef, useState } from 'react';
import { apiFetch } from '../lib/api';
import type { CustomVoice } from '../types';

interface VoiceStudioModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSaved: (voice: CustomVoice) => void;
}

export const VoiceStudioModal: React.FC<VoiceStudioModalProps> = ({
  isOpen,
  onClose,
  onSaved,
}) => {
  const [name, setName] = useState('');
  const [category, setCategory] = useState<'رجل' | 'ست' | 'طفل' | 'راوي' | 'رعب'>('راوي');
  // v1.2.16: 'clone' = «صوتي المستنسخ» (real cloning of the owner's own
  // voice); 'profile' = the legacy voiceprint approximation.
  const [mode, setMode] = useState<'clone' | 'profile'>('clone');
  const [audioBlob, setAudioBlob] = useState<Blob | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [recording, setRecording] = useState(false);
  const [recordSeconds, setRecordSeconds] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const recordCapSec = mode === 'clone' ? 60 : 30;

  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<number | null>(null);
  const streamRef = useRef<MediaStream | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) window.clearInterval(timerRef.current);
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      streamRef.current?.getTracks().forEach((t) => t.stop());
    };
  }, [previewUrl]);

  if (!isOpen) return null;

  const setSelectedBlob = (blob: Blob) => {
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    setAudioBlob(blob);
    setPreviewUrl(URL.createObjectURL(blob));
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setError(null);
    setSelectedBlob(file);
  };

  const startRecording = async () => {
    setError(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      const recorder = new MediaRecorder(stream);
      chunksRef.current = [];
      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) chunksRef.current.push(ev.data);
      };
      recorder.onstop = () => {
        const blob = new Blob(chunksRef.current, { type: 'audio/webm' });
        setSelectedBlob(blob);
        stream.getTracks().forEach((t) => t.stop());
      };
      recorderRef.current = recorder;
      recorder.start();
      setRecording(true);
      setRecordSeconds(0);
      timerRef.current = window.setInterval(() => {
        setRecordSeconds((prev) => {
          if (prev >= recordCapSec - 1) {
            stopRecording();
            return recordCapSec;
          }
          return prev + 1;
        });
      }, 1000);
    } catch {
      setError('تعذر الوصول إلى الميكروفون. تأكد من السماح للمتصفح بالوصول للصوت.');
    }
  };

  const stopRecording = () => {
    if (timerRef.current) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (recorderRef.current && recorderRef.current.state !== 'inactive') {
      recorderRef.current.stop();
    }
    setRecording(false);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!audioBlob) {
      setError('ارفع ملفاً صوتياً (MP3/WAV/M4A) أو سجل صوتك أولاً.');
      return;
    }
    if (!name.trim()) {
      setError('اكتب اسماً للصوت الجديد.');
      return;
    }
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const form = new FormData();
      form.append('name', name.trim());
      form.append('category', category);
      form.append('durationSec', String(Math.max(10, recordSeconds || 12)));
      form.append('audio', audioBlob, 'custom_voice.webm');

      if (mode === 'clone') {
        const res = await apiFetch<{
          voice: CustomVoice;
          cloneStatus?: string;
          message?: string;
        }>('/api/voices/clone', {
          method: 'POST',
          body: form,
        });
        onSaved(res.voice);
        if (res.message) {
          // Saved, but activation needs attention (e.g. the cloning
          // service is not configured yet) — show the honest reason
          // and keep the modal open so the owner actually reads it.
          setNotice(res.message);
          return;
        }
        setName('');
        setAudioBlob(null);
        if (previewUrl) URL.revokeObjectURL(previewUrl);
        setPreviewUrl(null);
        onClose();
        return;
      }

      const res = await apiFetch<{ voice: CustomVoice }>('/api/voices/custom', {
        method: 'POST',
        body: form,
      });
      setName('');
      setAudioBlob(null);
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      setPreviewUrl(null);
      onSaved(res.voice);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'فشل حفظ الصوت.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm">
      <div className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-2xl border border-purple-500/30 bg-[#100E18] p-6 shadow-2xl">
        <div className="flex items-center justify-between gap-3 border-b border-white/10 pb-4">
          <h2 className="min-w-0 font-display text-lg font-bold text-white">
            {mode === 'clone'
              ? 'صوتي المستنسخ — استنساخ صوتي حقيقي'
              : 'إضافة بصمة صوتية (تقريب بأصوات المكتبة)'}
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="flex min-h-[40px] min-w-[40px] shrink-0 items-center justify-center rounded-lg text-zinc-400 hover:bg-white/10 hover:text-white"
            aria-label="إغلاق"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <form onSubmit={handleSave} className="mt-5 space-y-5">
          {error && (
            <div className="rounded-xl border border-red-500/40 bg-red-950/40 px-4 py-2.5 text-xs text-red-200">
              {error}
            </div>
          )}
          {notice && (
            <div className="rounded-xl border border-amber-500/40 bg-amber-950/40 px-4 py-2.5 text-xs text-amber-200">
              {notice}
            </div>
          )}

          <div>
            <label className="block text-xs font-medium text-zinc-300">
              نوع الصوت
            </label>
            <div className="mt-1.5 grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setMode('clone')}
                className={`min-h-[44px] rounded-xl border px-3 py-2 text-xs font-bold transition ${
                  mode === 'clone'
                    ? 'border-amber-500 bg-amber-500/15 text-amber-200'
                    : 'border-white/15 bg-[#07060B] text-zinc-300 hover:bg-white/5'
                }`}
              >
                صوتي المستنسخ (صوتي الحقيقي)
              </button>
              <button
                type="button"
                onClick={() => setMode('profile')}
                className={`min-h-[44px] rounded-xl border px-3 py-2 text-xs font-bold transition ${
                  mode === 'profile'
                    ? 'border-purple-500 bg-purple-600/15 text-purple-200'
                    : 'border-white/15 bg-[#07060B] text-zinc-300 hover:bg-white/5'
                }`}
              >
                بصمة صوتية (تقريب)
              </button>
            </div>
            <p className="mt-1.5 text-[11px] leading-relaxed text-zinc-400">
              {mode === 'clone'
                ? 'سجّل عينة من صوتك (من 30 إلى 60 ثانية) وسيحكي التطبيق بصوتك المستنسخ فعلاً. يحتاج مفتاح ElevenLabs أو خدمة XTTS مُعدّة من لوحة المالك.'
                : 'تُحلَّل بصمة صوتك ويُقرَّب بأقرب صوت من المكتبة مع ضبط النبرة — لا يحتاج أي إعداد إضافي.'}
            </p>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label className="block text-xs font-medium text-zinc-300">
                اسم الصوت
              </label>
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="مثال: صوتي الشخصي"
                className="mt-1.5 w-full min-h-[44px] rounded-xl border border-white/15 bg-[#07060B] px-3.5 text-sm text-white focus:border-purple-500 focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-zinc-300">
                تصنيف الصوت
              </label>
              <select
                value={category}
                onChange={(e) =>
                  setCategory(
                    e.target.value as 'رجل' | 'ست' | 'طفل' | 'راوي' | 'رعب',
                  )
                }
                className="mt-1.5 w-full min-h-[44px] rounded-xl border border-white/15 bg-[#07060B] px-3 text-sm text-white focus:border-purple-500 focus:outline-none"
              >
                <option value="رجل">رجل</option>
                <option value="ست">ست</option>
                <option value="طفل">طفل</option>
                <option value="راوي">راوي</option>
                <option value="رعب">رعب</option>
              </select>
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <label className="flex min-h-[56px] cursor-pointer flex-col items-center justify-center gap-1.5 rounded-xl border border-dashed border-purple-500/40 bg-[#07060B] p-4 text-center transition hover:border-purple-400">
              <Upload className="h-5 w-5 text-purple-400" />
              <span className="text-xs font-semibold text-zinc-200">
                رفع ملف صوتي (MP3 / WAV / M4A)
              </span>
              <input
                type="file"
                accept="audio/mp3,audio/mpeg,audio/wav,audio/x-m4a,audio/mp4,audio/webm,.mp3,.wav,.m4a"
                onChange={handleFileChange}
                className="hidden"
              />
            </label>

            {recording ? (
              <button
                type="button"
                onClick={stopRecording}
                className="flex min-h-[56px] flex-col items-center justify-center gap-1.5 rounded-xl border border-red-500/50 bg-red-950/30 p-4 text-red-200"
              >
                <Square className="h-5 w-5 fill-red-400 text-red-400" />
                <span className="font-mono-num text-xs font-bold">
                  إيقاف التسجيل ({recordSeconds} / {recordCapSec} ث)
                </span>
              </button>
            ) : (
              <button
                type="button"
                onClick={startRecording}
                className="flex min-h-[56px] flex-col items-center justify-center gap-1.5 rounded-xl border border-amber-500/40 bg-[#07060B] p-4 text-amber-300 transition hover:bg-amber-500/10"
              >
                <Mic className="h-5 w-5" />
                <span className="text-xs font-semibold">
                  {mode === 'clone'
                    ? 'تسجيل مباشر من الميكروفون (30–60 ث)'
                    : 'تسجيل مباشر من الميكروفون (10–30 ث)'}
                </span>
              </button>
            )}
          </div>

          {previewUrl && (
            <div className="rounded-xl border border-white/10 bg-[#07060B] p-3.5">
              <div className="mb-2 flex items-center gap-2 text-xs text-purple-300">
                <Volume2 className="h-4 w-4" />
                <span>معاينة العينة الصوتية قبل الحفظ:</span>
              </div>
              <audio src={previewUrl} controls className="w-full h-10" />
            </div>
          )}

          <p className="text-xs text-zinc-400">
            {mode === 'clone'
              ? 'تُحفظ العينة مشفّرة لحسابك فقط، ويُنشأ الاستنساخ مرة واحدة على خدمة الاستنساخ المُعدّة ثم يُعاد استخدامه في كل فيديوهاتك.'
              : 'يتم تحليل بصمة الصوت وحفظها مشفّرة لحسابك فقط ولا تظهر لأي مستخدم آخر.'}
          </p>

          <div className="flex flex-wrap items-center justify-end gap-3 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="min-h-[44px] rounded-xl border border-white/15 px-4 py-2 text-sm font-medium text-zinc-300 hover:bg-white/5"
            >
              إلغاء
            </button>
            <button
              type="submit"
              disabled={saving}
              className="min-h-[44px] rounded-xl bg-gradient-to-l from-purple-600 to-fuchsia-600 px-5 py-2 text-sm font-bold text-white hover:from-purple-500 hover:to-fuchsia-500 disabled:opacity-50"
            >
              {saving
                ? mode === 'clone'
                  ? 'جاري الحفظ وإنشاء الاستنساخ...'
                  : 'جاري التشفير والتحليل...'
                : mode === 'clone'
                  ? 'حفظ وإنشاء صوتي المستنسخ'
                  : 'حفظ الصوت في مكتبتي'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
