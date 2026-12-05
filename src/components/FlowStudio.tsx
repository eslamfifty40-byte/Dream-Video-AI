import {
  ArrowDown,
  ArrowUp,
  Check,
  Copy,
  Download,
  Film,
  ImagePlus,
  Mic,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Share2,
  ShieldCheck,
  Square,
  Trash2,
  Upload,
  UserCircle2,
  Volume2,
  Wand2,
} from 'lucide-react';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch, fetchAuthorizedBlobUrl } from '../lib/api';
import type {
  BuiltinVoice,
  CustomVoice,
  ProjectItem,
  SceneItem,
  VoiceTone,
} from '../types';
import { VoiceStudioModal } from './VoiceStudioModal';
import { formatDurationSec, toWesternDigits } from '../lib/format';

interface FlowStudioProps {
  projects: ProjectItem[];
  onProjectsChange: () => Promise<void>;
  onCreditsRefresh: () => Promise<void>;
}

const GENRES = ['دراما', 'رعب', 'كوميدي', 'غموض وإثارة', 'قصص واقعية'] as const;

export const FlowStudio: React.FC<FlowStudioProps> = ({
  projects,
  onProjectsChange,
  onCreditsRefresh,
}) => {
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const [title, setTitle] = useState('قصة جديدة بالذكاء الاصطناعي');
  const [genre, setGenre] = useState<string>('دراما');
  // Free-form duration (v1.1.3): the owner types minutes + seconds
  // himself (Latin digits, fields fully clearable). Valid total range:
  // 30 seconds .. 30 minutes; anything outside shows a clear error.
  const [durationMinText, setDurationMinText] = useState('5');
  const [durationSecText, setDurationSecText] = useState('0');
  const durationTotalSec =
    (parseInt(durationMinText || '0', 10) || 0) * 60 +
    (parseInt(durationSecText || '0', 10) || 0);
  const durationError =
    durationTotalSec < 30 || durationTotalSec > 30 * 60
      ? 'مدة الفيديو لازم تكون من 30 ثانية إلى 30 دقيقة.'
      : null;
  const [aspectRatio, setAspectRatio] = useState<'9:16' | '16:9' | '1:1'>('9:16');
  // v1.2.17: narrator animation mode per project — 'lipsync' (classic)
  // or 'acting' («التمثيل الكامل»: full body/hand performance).
  const [narratorAnimationMode, setNarratorAnimationMode] = useState<
    'lipsync' | 'acting'
  >('lipsync');
  const [resolution, setResolution] = useState<'360p' | '720p' | '1080p'>('720p');
  const [captionsEnabled, setCaptionsEnabled] = useState(true);
  const [musicEnabled, setMusicEnabled] = useState(true);
  const [storyText, setStoryText] = useState('');
  const [scenes, setScenes] = useState<SceneItem[]>([]);
  const [hasNarratorImage, setHasNarratorImage] = useState(false);
  const [narratorPreviewUrl, setNarratorPreviewUrl] = useState<string | null>(null);
  const [faceLockInfo, setFaceLockInfo] = useState<ProjectItem['faceLock']>(null);

  const [builtinVoices, setBuiltinVoices] = useState<BuiltinVoice[]>([]);
  const [customVoices, setCustomVoices] = useState<CustomVoice[]>([]);
  const [tones, setTones] = useState<VoiceTone[]>([
    'هادي',
    'رعب',
    'حماسي',
    'حزين',
    'بيهمس',
    'بيضحك',
    'بيصرخ',
  ]);
  const [defaultVoiceId, setDefaultVoiceId] = useState('tarek');
  const [previewAudioUrl, setPreviewAudioUrl] = useState<string | null>(null);
  const [previewingVoiceId, setPreviewingVoiceId] = useState<string | null>(null);
  const [showVoiceModal, setShowVoiceModal] = useState(false);
  const [editingVoiceId, setEditingVoiceId] = useState<string | null>(null);
  const [editingVoiceName, setEditingVoiceName] = useState('');

  // Dictation state
  const [dictating, setDictating] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const micRecorderRef = useRef<MediaRecorder | null>(null);
  const micChunksRef = useRef<Blob[]>([]);

  // Pipeline state
  const [generatingScript, setGeneratingScript] = useState(false);
  const [generatingImgSceneIdx, setGeneratingImgSceneIdx] = useState<number | null>(null);
  const [renderStatus, setRenderStatus] = useState<
    'draft' | 'rendering' | 'completed' | 'failed'
  >('draft');
  const [renderProgress, setRenderProgress] = useState(0);
  const [renderStage, setRenderStage] = useState('مسودة جاهزة');
  const [renderError, setRenderError] = useState<string | null>(null);
  const [outputVideoBlobUrl, setOutputVideoBlobUrl] = useState<string | null>(null);
  const [autoSaveLabel, setAutoSaveLabel] = useState('محفوظ تلقائياً');
  const [studioAlert, setStudioAlert] = useState<string | null>(null);

  const dragIdxRef = useRef<number | null>(null);
  const autoSaveTimerRef = useRef<number | null>(null);

  const loadVoices = useCallback(async () => {
    try {
      const data = await apiFetch<{
        builtinVoices: BuiltinVoice[];
        customVoices: CustomVoice[];
        tones: VoiceTone[];
      }>('/api/voices');
      setBuiltinVoices(data.builtinVoices);
      setCustomVoices(data.customVoices);
      if (data.tones?.length) setTones(data.tones);
    } catch {
      // Ignore silent load error
    }
  }, []);

  useEffect(() => {
    void loadVoices();
  }, [loadVoices]);

  const loadProjectIntoEditor = useCallback(async (prj: ProjectItem) => {
    setActiveProjectId(prj.id);
    setTitle(prj.title);
    setGenre(prj.genre || 'دراما');
    const loadedTotalSec =
      prj.target_duration_sec ?? prj.target_duration_min * 60;
    setDurationMinText(String(Math.floor(loadedTotalSec / 60)));
    setDurationSecText(String(loadedTotalSec % 60));
    setAspectRatio(prj.aspect_ratio || '9:16');
    setNarratorAnimationMode(
      prj.narratorAnimationMode === 'acting' ? 'acting' : 'lipsync',
    );
    setResolution(prj.resolution || '720p');
    setCaptionsEnabled(prj.captionsEnabled);
    setMusicEnabled(prj.musicEnabled);
    setStoryText(prj.story_text || '');
    setScenes(prj.scenes || []);
    setHasNarratorImage(prj.hasNarratorImage);
    setFaceLockInfo(prj.faceLock);
    setRenderStatus(prj.status);
    setRenderProgress(prj.progress);
    setRenderStage(prj.current_stage);
    setRenderError(prj.error_message);
    setOutputVideoBlobUrl(null);
    setNarratorPreviewUrl(null);

    if (prj.hasNarratorImage) {
      fetchAuthorizedBlobUrl(`/api/projects/${prj.id}/narrator-image`)
        .then(setNarratorPreviewUrl)
        .catch(() => {});
    }
    if (prj.hasOutputVideo) {
      fetchAuthorizedBlobUrl(`/api/projects/${prj.id}/video`)
        .then(setOutputVideoBlobUrl)
        .catch(() => {});
    }
  }, []);

  // Load latest project on mount if none selected
  useEffect(() => {
    if (!activeProjectId && projects.length > 0) {
      void loadProjectIntoEditor(projects[0]);
    }
  }, [activeProjectId, projects, loadProjectIntoEditor]);

  const ensureProjectExists = async (): Promise<string> => {
    if (activeProjectId) return activeProjectId;
    const created = await apiFetch<{ id: string }>('/api/projects', {
      method: 'POST',
      body: JSON.stringify({
        title,
        genre,
        targetDurationSec: durationTotalSec,
        aspectRatio,
        resolution,
        captionsEnabled,
        musicEnabled,
        storyText,
        scenes,
        narratorAnimationMode,
      }),
    });
    setActiveProjectId(created.id);
    await onProjectsChange();
    return created.id;
  };

  // Auto-save whenever edits occur
  useEffect(() => {
    if (!activeProjectId) return;
    if (autoSaveTimerRef.current) window.clearTimeout(autoSaveTimerRef.current);
    setAutoSaveLabel('جاري الحفظ...');
    autoSaveTimerRef.current = window.setTimeout(async () => {
      try {
        await apiFetch(`/api/projects/${activeProjectId}`, {
          method: 'PUT',
          body: JSON.stringify({
            title,
            genre,
            targetDurationSec: durationTotalSec,
            aspectRatio,
            resolution,
            captionsEnabled,
            musicEnabled,
            storyText,
            scenes,
            narratorAnimationMode,
          }),
        });
        setAutoSaveLabel('محفوظ تلقائياً');
      } catch {
        setAutoSaveLabel('تعذر الحفظ التلقائي');
      }
    }, 900);

    return () => {
      if (autoSaveTimerRef.current) window.clearTimeout(autoSaveTimerRef.current);
    };
  }, [
    activeProjectId,
    title,
    genre,
    durationMinText,
    durationSecText,
    aspectRatio,
    narratorAnimationMode,
    resolution,
    captionsEnabled,
    musicEnabled,
    storyText,
    scenes,
  ]);

  // Poll active render job progress.
  // v1.2.13: the old effect stopped polling the moment local status left
  // 'rendering', and background tabs throttle timers — together they froze
  // the progress panel (it showed 26% while the server was already at
  // 61%). Now: keep polling through 'failed' too (the server auto-resumes
  // since v1.2.12, so status flips back to 'rendering' on its own), and
  // force an immediate refresh whenever the tab becomes visible again.
  useEffect(() => {
    if (!activeProjectId || renderStatus === 'completed') return;
    let cancelled = false;
    const tick = async () => {
      try {
        const st = await apiFetch<{
          status: 'draft' | 'rendering' | 'completed' | 'failed';
          progress: number;
          currentStage: string;
          scenes: SceneItem[];
          hasOutputVideo: boolean;
          errorMessage: string | null;
        }>(`/api/projects/${activeProjectId}/status`);
        if (cancelled) return;

        setRenderStatus(st.status);
        setRenderProgress(st.progress);
        setRenderStage(st.currentStage);
        setRenderError(st.errorMessage);
        if (st.scenes?.length) setScenes(st.scenes);

        if (st.status === 'completed' && st.hasOutputVideo) {
          const url = await fetchAuthorizedBlobUrl(
            `/api/projects/${activeProjectId}/video`,
          );
          if (cancelled) return;
          setOutputVideoBlobUrl(url);
          await onProjectsChange();
          await onCreditsRefresh();
        }
      } catch {
        // Keep polling gracefully
      }
    };
    const interval = window.setInterval(tick, 2500);
    const onVisible = () => {
      if (document.visibilityState === 'visible') void tick();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    void tick();
    return () => {
      cancelled = true;
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, [activeProjectId, renderStatus, onProjectsChange, onCreditsRefresh]);

  const handleCreateNewProject = async () => {
    const created = await apiFetch<{ id: string }>('/api/projects', {
      method: 'POST',
      body: JSON.stringify({
        title: `مشروع جديد ${projects.length + 1}`,
        genre: 'دراما',
        targetDurationSec: 300,
        aspectRatio: '9:16',
        resolution: '720p',
      }),
    });
    await onProjectsChange();
    setActiveProjectId(created.id);
    setTitle(`مشروع جديد ${projects.length + 1}`);
    setNarratorAnimationMode('lipsync');
    setStoryText('');
    setScenes([]);
    setHasNarratorImage(false);
    setNarratorPreviewUrl(null);
    setFaceLockInfo(null);
    setRenderStatus('draft');
    setRenderProgress(0);
    setOutputVideoBlobUrl(null);
  };

  const handleDuplicateProject = async (id: string) => {
    await apiFetch(`/api/projects/${id}/duplicate`, { method: 'POST' });
    await onProjectsChange();
  };

  const handleDeleteProject = async (id: string) => {
    await apiFetch(`/api/projects/${id}`, { method: 'DELETE' });
    if (activeProjectId === id) {
      setActiveProjectId(null);
    }
    await onProjectsChange();
  };

  const handleUploadNarratorPhoto = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setStudioAlert(null);
    try {
      const pid = await ensureProjectExists();
      const form = new FormData();
      form.append('image', file);
      const res = await apiFetch<{
        faceLock: ProjectItem['faceLock'];
        hasNarratorImage: boolean;
      }>(`/api/projects/${pid}/narrator-image`, {
        method: 'POST',
        body: form,
      });
      setHasNarratorImage(res.hasNarratorImage);
      setFaceLockInfo(res.faceLock);
      setNarratorPreviewUrl(URL.createObjectURL(file));
    } catch (err) {
      setStudioAlert(
        err instanceof Error ? err.message : 'تعذر رفع صورة الراوي وقفل الملامح.',
      );
    }
  };

  const handleToggleDictation = async () => {
    if (dictating) {
      micRecorderRef.current?.stop();
      setDictating(false);
      return;
    }
    setStudioAlert(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const rec = new MediaRecorder(stream);
      micChunksRef.current = [];
      rec.ondataavailable = (ev) => {
        if (ev.data.size > 0) micChunksRef.current.push(ev.data);
      };
      rec.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        const blob = new Blob(micChunksRef.current, { type: 'audio/webm' });
        setTranscribing(true);
        try {
          const form = new FormData();
          form.append('audio', blob, 'dictation.webm');
          const res = await apiFetch<{ text: string }>('/api/ai/transcribe', {
            method: 'POST',
            body: form,
          });
          if (res.text) {
            setStoryText((prev) => (prev ? `${prev}\n${res.text}` : res.text));
          }
        } catch (err) {
          setStudioAlert(
            err instanceof Error ? err.message : 'تعذر تحويل الصوت لنص.',
          );
        } finally {
          setTranscribing(false);
        }
      };
      micRecorderRef.current = rec;
      rec.start();
      setDictating(true);
    } catch {
      setStudioAlert('لم يتم منح صلاحية الميكروفون للإملاء الصوتي.');
    }
  };

  const handlePreviewVoice = async (voiceId: string, tone: string = 'هادي') => {
    setPreviewingVoiceId(voiceId);
    setStudioAlert(null);
    try {
      const res = await apiFetch<{ audioDataUrl: string }>('/api/voices/preview', {
        method: 'POST',
        body: JSON.stringify({ voiceId, tone }),
      });
      setPreviewAudioUrl(res.audioDataUrl);
      const audio = new Audio(res.audioDataUrl);
      void audio.play();
    } catch (err) {
      setStudioAlert(err instanceof Error ? err.message : 'تعذر تشغيل معاينة الصوت.');
    } finally {
      setPreviewingVoiceId(null);
    }
  };

  const handleRenameCustomVoice = async (id: string) => {
    if (!editingVoiceName.trim()) return;
    await apiFetch(`/api/voices/custom/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ name: editingVoiceName.trim() }),
    });
    setEditingVoiceId(null);
    setEditingVoiceName('');
    await loadVoices();
  };

  const handleDeleteCustomVoice = async (id: string) => {
    await apiFetch(`/api/voices/custom/${id}`, { method: 'DELETE' });
    if (defaultVoiceId === id) setDefaultVoiceId('tarek');
    await loadVoices();
  };

  // v1.2.16: retry creating the remote clone (after the owner adds the
  // ElevenLabs key / XTTS URL in the admin panel).
  const [activatingCloneId, setActivatingCloneId] = useState<string | null>(null);
  const handleActivateClone = async (id: string) => {
    setActivatingCloneId(id);
    setStudioAlert(null);
    try {
      await apiFetch(`/api/voices/clone/${id}/activate`, { method: 'POST' });
      await loadVoices();
    } catch (err) {
      setStudioAlert(
        err instanceof Error ? err.message : 'تعذر تفعيل الاستنساخ الآن.',
      );
      await loadVoices();
    } finally {
      setActivatingCloneId(null);
    }
  };

  // ---- «تسجيلي أنا» (v1.2.16): the owner's own recorded audio --------
  // One small recorder shared by the per-scene clip control and the
  // full-narration control; `audioRecTarget` says which one is live.
  const [audioRecTarget, setAudioRecTarget] = useState<
    { type: 'scene'; idx: number } | { type: 'narration' } | null
  >(null);
  const [audioRecSeconds, setAudioRecSeconds] = useState(0);
  const [sceneAudioBusyIdx, setSceneAudioBusyIdx] = useState<number | null>(null);
  const [narrationBusy, setNarrationBusy] = useState(false);
  const [narrationResult, setNarrationResult] = useState<string | null>(null);
  const audioRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const audioStreamRef = useRef<MediaStream | null>(null);
  const audioTimerRef = useRef<number | null>(null);
  const audioDoneRef = useRef<((blob: Blob) => void) | null>(null);

  const stopAudioRecording = useCallback(() => {
    if (audioTimerRef.current) {
      window.clearInterval(audioTimerRef.current);
      audioTimerRef.current = null;
    }
    if (audioRecorderRef.current && audioRecorderRef.current.state !== 'inactive') {
      audioRecorderRef.current.stop();
    }
    setAudioRecTarget(null);
  }, []);

  const startAudioRecording = async (
    target: { type: 'scene'; idx: number } | { type: 'narration' },
    onDone: (blob: Blob) => void,
  ) => {
    setStudioAlert(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      audioStreamRef.current = stream;
      const recorder = new MediaRecorder(stream);
      audioChunksRef.current = [];
      audioDoneRef.current = onDone;
      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) audioChunksRef.current.push(ev.data);
      };
      recorder.onstop = () => {
        const blob = new Blob(audioChunksRef.current, { type: 'audio/webm' });
        stream.getTracks().forEach((t) => t.stop());
        const done = audioDoneRef.current;
        audioDoneRef.current = null;
        if (done) done(blob);
      };
      audioRecorderRef.current = recorder;
      recorder.start();
      setAudioRecTarget(target);
      setAudioRecSeconds(0);
      audioTimerRef.current = window.setInterval(() => {
        setAudioRecSeconds((s) => s + 1);
      }, 1000);
    } catch {
      setStudioAlert('تعذر الوصول إلى الميكروفون. تأكد من السماح للمتصفح بالوصول للصوت.');
    }
  };

  useEffect(() => {
    return () => {
      if (audioTimerRef.current) window.clearInterval(audioTimerRef.current);
      audioStreamRef.current?.getTracks().forEach((t) => t.stop());
    };
  }, []);

  const uploadSceneAudio = async (idx: number, blob: Blob, filename: string) => {
    setSceneAudioBusyIdx(idx);
    setStudioAlert(null);
    try {
      const pid = await ensureProjectExists();
      // The scene must exist server-side before attaching audio to it.
      await apiFetch(`/api/projects/${pid}`, {
        method: 'PUT',
        body: JSON.stringify({
          title,
          genre,
          targetDurationSec: durationTotalSec,
          aspectRatio,
          resolution,
          captionsEnabled,
          musicEnabled,
          storyText,
          scenes,
          narratorAnimationMode,
        }),
      });
      const form = new FormData();
      form.append('audio', blob, filename);
      const res = await apiFetch<{ scene: SceneItem }>(
        `/api/projects/${pid}/scenes/${idx}/audio`,
        { method: 'POST', body: form },
      );
      setScenes((prev) =>
        prev.map((item, i) => (i === idx ? { ...item, ...res.scene } : item)),
      );
    } catch (err) {
      setStudioAlert(
        err instanceof Error ? err.message : 'تعذر حفظ تسجيل المشهد.',
      );
    } finally {
      setSceneAudioBusyIdx(null);
    }
  };

  const removeSceneAudio = async (idx: number) => {
    if (!activeProjectId) return;
    setSceneAudioBusyIdx(idx);
    try {
      const res = await apiFetch<{ scene: SceneItem }>(
        `/api/projects/${activeProjectId}/scenes/${idx}/audio`,
        { method: 'DELETE' },
      );
      setScenes((prev) =>
        prev.map((item, i) => (i === idx ? { ...item, ...res.scene } : item)),
      );
    } catch (err) {
      setStudioAlert(
        err instanceof Error ? err.message : 'تعذر حذف تسجيل المشهد.',
      );
    } finally {
      setSceneAudioBusyIdx(null);
    }
  };

  const uploadNarration = async (blob: Blob, filename: string) => {
    setNarrationBusy(true);
    setNarrationResult(null);
    setStudioAlert(null);
    try {
      const pid = await ensureProjectExists();
      await apiFetch(`/api/projects/${pid}`, {
        method: 'PUT',
        body: JSON.stringify({
          title,
          genre,
          targetDurationSec: durationTotalSec,
          aspectRatio,
          resolution,
          captionsEnabled,
          musicEnabled,
          storyText,
          scenes,
          narratorAnimationMode,
        }),
      });
      const form = new FormData();
      form.append('audio', blob, filename);
      const res = await apiFetch<{
        scenesCount: number;
        segmentsDetected: number;
        mappedSceneIndices: number[];
      }>(`/api/projects/${pid}/narration`, { method: 'POST', body: form });
      const covered = res.mappedSceneIndices.length;
      setNarrationResult(
        covered >= res.scenesCount
          ? `تم تقسيم تسجيلك بنجاح: ${res.segmentsDetected} مقطع غطّت كل المشاهد (${res.scenesCount}). كل المشاهد هتتقال بصوتك.`
          : `تم تقسيم تسجيلك إلى ${res.segmentsDetected} مقطع: اتغطّى ${covered} من ${res.scenesCount} مشهد بصوتك، وباقي المشاهد هتتقال بالصوت المختار لكل مشهد.`,
      );
      await onProjectsChange();
    } catch (err) {
      setStudioAlert(
        err instanceof Error ? err.message : 'تعذر رفع تسجيل التعليق.',
      );
    } finally {
      setNarrationBusy(false);
    }
  };

  const removeNarration = async () => {
    if (!activeProjectId) return;
    setNarrationBusy(true);
    try {
      await apiFetch(`/api/projects/${activeProjectId}/narration`, {
        method: 'DELETE',
      });
      setNarrationResult(null);
      await onProjectsChange();
    } catch (err) {
      setStudioAlert(
        err instanceof Error ? err.message : 'تعذر حذف تسجيل التعليق.',
      );
    } finally {
      setNarrationBusy(false);
    }
  };

  const activeProjectItem = projects.find((p) => p.id === activeProjectId);

  const handleGenerateScenesFromStory = async () => {
    if (!storyText.trim()) {
      setStudioAlert('اكتب القصة أو سجلها بالصوت أولاً.');
      return;
    }
    if (durationError) {
      setStudioAlert(durationError);
      return;
    }
    setStudioAlert(null);
    setGeneratingScript(true);
    try {
      await ensureProjectExists();
      const res = await apiFetch<{ scenes: SceneItem[] }>(
        '/api/ai/generate-scenes',
        {
          method: 'POST',
          body: JSON.stringify({
            storyText,
            genre,
            targetDurationSec: durationTotalSec,
            defaultVoiceId,
          }),
        },
      );
      setScenes(res.scenes);
    } catch (err) {
      setStudioAlert(
        err instanceof Error ? err.message : 'تعذر تقسيم وتجهيز المشاهد.',
      );
    } finally {
      setGeneratingScript(false);
    }
  };

  const handleGenerateSceneBRollImage = async (idx: number) => {
    const sc = scenes[idx];
    if (!sc) return;
    setGeneratingImgSceneIdx(idx);
    try {
      const res = await apiFetch<{ imageDataUrl: string }>(
        '/api/ai/generate-broll-image',
        {
          method: 'POST',
          body: JSON.stringify({
            prompt: sc.visualPrompt || sc.text,
            genre,
            aspectRatio,
          }),
        },
      );
      setScenes((prev) =>
        prev.map((item, i) =>
          i === idx ? { ...item, imageUrl: res.imageDataUrl, type: 'broll' } : item,
        ),
      );
    } catch (err) {
      setStudioAlert(err instanceof Error ? err.message : 'تعذر توليد صورة المشهد.');
    } finally {
      setGeneratingImgSceneIdx(null);
    }
  };

  const handleUploadSceneImage = (
    idx: number,
    e: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setScenes((prev) =>
          prev.map((item, i) =>
            i === idx ? { ...item, imageUrl: reader.result as string, type: 'broll' } : item,
          ),
        );
      }
    };
    reader.readAsDataURL(file);
  };

  const moveScene = (from: number, to: number) => {
    if (to < 0 || to >= scenes.length) return;
    const copy = [...scenes];
    const [moved] = copy.splice(from, 1);
    copy.splice(to, 0, moved);
    setScenes(copy.map((s, i) => ({ ...s, order: i })));
  };

  const handleStartFullRender = async (singleSceneIndex?: number) => {
    setStudioAlert(null);
    if (typeof singleSceneIndex !== 'number' && durationError) {
      setStudioAlert(durationError);
      return;
    }
    try {
      const pid = await ensureProjectExists();
      if (scenes.length === 0) {
        setStudioAlert('اضغط أولاً على «تجهيز القصة والمشاهد» قبل إنتاج الفيديو.');
        return;
      }
      await apiFetch(`/api/projects/${pid}`, {
        method: 'PUT',
        body: JSON.stringify({
          title,
          genre,
          targetDurationSec: durationTotalSec,
          aspectRatio,
          resolution,
          captionsEnabled,
          musicEnabled,
          storyText,
          scenes,
          narratorAnimationMode,
        }),
      });
      const renderRes = await apiFetch<{ warnings?: string[] }>(
        `/api/projects/${pid}/render`,
        {
          method: 'POST',
          body: JSON.stringify(
            typeof singleSceneIndex === 'number' ? { singleSceneIndex } : {},
          ),
        },
      );
      // v1.2.17: surface preflight warnings (e.g. acting mode chosen
      // but the acting service is not configured yet).
      if (renderRes.warnings?.length) {
        setStudioAlert(renderRes.warnings.join(' '));
      }
      setRenderStatus('rendering');
      setRenderStage(
        typeof singleSceneIndex === 'number'
          ? `جاري إعادة توليد المشهد ${singleSceneIndex + 1}...`
          : 'جاري تشغيل معالج الفيديو في الخلفية...',
      );
    } catch (err) {
      setStudioAlert(err instanceof Error ? err.message : 'تعذر بدء تجهيز الفيديو.');
    }
  };

  const handleDownloadMp4 = async () => {
    if (!activeProjectId) return;
    try {
      // v1.1.3: signed download link + a plain anchor navigation. The
      // server answers with Content-Disposition: attachment, so the
      // Android WebView's DownloadListener hands the MP4 to the system
      // DownloadManager and the app stays exactly where it is. The old
      // blob: URL approach could not be downloaded by the WebView and
      // threw the owner out of the app.
      const { url } = await apiFetch<{ url: string }>(
        `/api/projects/${activeProjectId}/download-link`,
        { method: 'POST' },
      );
      const a = document.createElement('a');
      a.href = url;
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch {
      setStudioAlert('تعذر تنزيل ملف الفيديو.');
    }
  };

  const handleDownloadPartial = async () => {
    if (!activeProjectId) return;
    try {
      // v1.2.14: assemble the scenes completed so far into one MP4 and
      // download it right away — the owner never has to wait for the
      // full render to watch what already exists.
      const { url } = await apiFetch<{ url: string }>(
        `/api/projects/${activeProjectId}/partial-video-link`,
        { method: 'POST' },
      );
      const a = document.createElement('a');
      a.href = url;
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch {
      setStudioAlert('لا توجد مشاهد مكتملة بعد للتحميل.');
    }
  };

  const handleShareDirect = async (channel: 'whatsapp' | 'telegram' | 'facebook' | 'native') => {
    const shareText = `شاهد فيديو "${title}" المصنوع بالذكاء الاصطناعي على Dream Video AI`;
    const shareUrl = window.location.href;
    if (channel === 'native' && navigator.share) {
      try {
        await navigator.share({ title, text: shareText, url: shareUrl });
        return;
      } catch {
        // Fallback if cancelled
      }
    }
    const targetUrl =
      channel === 'whatsapp'
        ? `https://wa.me/?text=${encodeURIComponent(`${shareText} ${shareUrl}`)}`
        : channel === 'telegram'
          ? `https://t.me/share/url?url=${encodeURIComponent(shareUrl)}&text=${encodeURIComponent(shareText)}`
          : `https://www.facebook.com/sharer/sharer.php?u=${encodeURIComponent(shareUrl)}`;
    window.open(targetUrl, '_blank', 'noopener,noreferrer');
  };

  const allVoicesOptions = [
    ...builtinVoices.map((v) => ({ id: v.id, label: `${v.name} (${v.roleLabel})` })),
    ...customVoices.map((v) => ({
      id: v.id,
      label:
        v.kind === 'clone'
          ? `${v.name} (صوتي المستنسخ)`
          : `${v.name} (صوت مخصص)`,
    })),
  ];

  return (
    <div className="grid gap-6 lg:grid-cols-12">
      {/* Right Column (RTL start): Saved Projects Library + Narrator Face ID Lock */}
      <aside className="min-w-0 space-y-6 lg:col-span-4">
        <section className="rounded-2xl border border-white/10 bg-[#100E18] p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="font-display text-base font-bold text-white">
              مكتبة مشاريعي ({projects.length})
            </h2>
            <button
              type="button"
              onClick={handleCreateNewProject}
              className="flex min-h-[38px] items-center gap-1.5 rounded-lg bg-purple-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-purple-500 whitespace-nowrap"
            >
              <Plus className="h-3.5 w-3.5" />
              مشروع جديد
            </button>
          </div>

          <div className="mt-4 max-h-56 space-y-2 overflow-y-auto pl-1">
            {projects.length === 0 ? (
              <p className="text-xs text-zinc-500">
                لا توجد مشاريع محفوظة بعد. ابدأ بكتابة قصتك وسيتم الحفظ تلقائياً.
              </p>
            ) : (
              projects.map((p) => (
                <div
                  key={p.id}
                  className={`flex items-center justify-between gap-2 rounded-xl border p-3 transition ${
                    p.id === activeProjectId
                      ? 'border-purple-500/60 bg-purple-950/25'
                      : 'border-white/5 bg-[#07060B] hover:border-white/15'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => loadProjectIntoEditor(p)}
                    className="min-w-0 flex-1 text-right"
                  >
                    <p className="truncate text-xs font-bold text-white">
                      {p.title}
                    </p>
                    <p className="mt-0.5 text-[11px] text-zinc-400">
                      {formatDurationSec(
                        p.target_duration_sec ?? p.target_duration_min * 60,
                      )}{' '}
                      · {p.aspect_ratio} ·{' '}
                      {p.status === 'completed'
                        ? 'مكتمل'
                        : p.status === 'rendering'
                          ? `${p.progress}%`
                          : p.status === 'failed'
                            ? 'قابل للاستكمال'
                            : 'مسودة'}
                    </p>
                  </button>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => handleDuplicateProject(p.id)}
                      title="نسخ المشروع"
                      className="flex min-h-[32px] min-w-[32px] items-center justify-center rounded-lg text-zinc-400 hover:bg-white/10 hover:text-white"
                    >
                      <Copy className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDeleteProject(p.id)}
                      title="حذف المشروع"
                      className="flex min-h-[32px] min-w-[32px] items-center justify-center rounded-lg text-zinc-400 hover:bg-red-500/15 hover:text-red-300"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </section>

        {/* Narrator Portrait + Face ID Lock */}
        <section className="rounded-2xl border border-white/10 bg-[#100E18] p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="font-display text-base font-bold text-white">
              صورة الراوي (Face ID Lock)
            </h2>
            {hasNarratorImage && (
              <span className="inline-flex items-center gap-1 text-xs font-semibold text-amber-300">
                <ShieldCheck className="h-4 w-4" />
                مثبّت 100%
              </span>
            )}
          </div>
          <p className="mt-1.5 text-xs leading-relaxed text-zinc-400 [overflow-wrap:anywhere]">
            ارفع صورة الشخص الذي سيحكي القصة — الملامح ولون البشرة والشعر مقفولة تماماً في كل الفريمات مع تحريك الشفايف والعيون والرأس.
          </p>

          <div className="mt-4 flex items-center gap-4">
            <div className="h-24 w-24 shrink-0 overflow-hidden rounded-2xl border border-amber-500/35 bg-[#07060B] flex items-center justify-center">
              {narratorPreviewUrl ? (
                <img
                  src={narratorPreviewUrl}
                  alt="صورة الراوي المثبّتة"
                  className="h-full w-full object-cover"
                />
              ) : (
                <UserCircle2 className="h-12 w-12 text-zinc-600" />
              )}
            </div>

            <div className="min-w-0 flex-1 space-y-2">
              <label className="flex min-h-[44px] cursor-pointer items-center justify-center gap-2 rounded-xl border border-purple-500/40 bg-purple-600/15 px-4 py-2 text-xs font-bold text-purple-200 hover:bg-purple-600/25">
                <Upload className="h-4 w-4" />
                {hasNarratorImage ? 'تغيير صورة الراوي' : 'رفع صورة الراوي'}
                <input
                  type="file"
                  accept="image/*"
                  onChange={handleUploadNarratorPhoto}
                  className="hidden"
                />
              </label>
              {faceLockInfo && (
                <p className="text-[11px] leading-relaxed text-zinc-400 [overflow-wrap:anywhere]">
                  {faceLockInfo.faceDescription}
                </p>
              )}
            </div>
          </div>
        </section>

        {/* Egyptian Voice Library + Custom Cloned Voices */}
        <section className="rounded-2xl border border-white/10 bg-[#100E18] p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="font-display text-base font-bold text-white">
              أصوات اللهجة المصرية
            </h2>
            <button
              type="button"
              onClick={() => setShowVoiceModal(true)}
              className="flex min-h-[38px] items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/15 px-3 py-1.5 text-xs font-bold text-amber-300 hover:bg-amber-500/25 whitespace-nowrap"
            >
              <Plus className="h-3.5 w-3.5" />
              إضافة صوت جديد
            </button>
          </div>

          {previewAudioUrl && (
            <div className="mt-3 rounded-xl border border-purple-500/30 bg-[#07060B] p-2.5">
              <audio src={previewAudioUrl} controls className="w-full h-9" />
            </div>
          )}

          {/* User Private Custom Cloned Voices */}
          {customVoices.length > 0 && (
            <div className="mt-4 space-y-2">
              <p className="text-xs font-semibold text-amber-300">
                أصواتي المضافة والمستنسخة (خاصة بحسابك ومشفّرة)
              </p>
              {customVoices.map((cv) => (
                <div
                  key={cv.id}
                  onClick={() => setDefaultVoiceId(cv.id)}
                  className={`cursor-pointer rounded-xl border p-3 transition ${
                    defaultVoiceId === cv.id
                      ? 'border-amber-500 bg-amber-500/10'
                      : 'border-white/10 bg-[#07060B]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      {editingVoiceId === cv.id ? (
                        <div className="flex items-center gap-1">
                          <input
                            type="text"
                            value={editingVoiceName}
                            onChange={(e) => setEditingVoiceName(e.target.value)}
                            onClick={(e) => e.stopPropagation()}
                            className="w-full rounded-lg border border-white/20 bg-[#100E18] px-2 py-1 text-xs text-white"
                          />
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleRenameCustomVoice(cv.id);
                            }}
                            className="rounded-lg bg-emerald-600 p-1.5 text-white"
                          >
                            <Check className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      ) : (
                        <>
                          <p className="truncate text-xs font-bold text-white">
                            {cv.name} · {cv.category}
                          </p>
                          <p className="truncate text-[11px] text-zinc-400">
                            {cv.voiceProfile.timbreNotes}
                          </p>
                        </>
                      )}
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handlePreviewVoice(cv.id);
                        }}
                        className="flex min-h-[32px] min-w-[32px] items-center justify-center rounded-lg bg-white/5 text-purple-300 hover:bg-white/10"
                        title="معاينة الصوت"
                      >
                        <Volume2 className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setEditingVoiceId(cv.id);
                          setEditingVoiceName(cv.name);
                        }}
                        className="flex min-h-[32px] min-w-[32px] items-center justify-center rounded-lg text-zinc-400 hover:bg-white/10"
                        title="إعادة تسمية"
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleDeleteCustomVoice(cv.id);
                        }}
                        className="flex min-h-[32px] min-w-[32px] items-center justify-center rounded-lg text-red-400 hover:bg-red-500/15"
                        title="حذف الصوت"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                  {cv.kind === 'clone' && (
                    <div
                      className="mt-2 flex flex-wrap items-center gap-2"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {cv.cloneStatus === 'ready' ? (
                        <span className="rounded-lg border border-emerald-500/40 bg-emerald-600/15 px-2 py-1 text-[11px] font-bold text-emerald-200">
                          صوتي المستنسخ — جاهز
                          {cv.cloneProvider === 'elevenlabs'
                            ? ' (ElevenLabs)'
                            : cv.cloneProvider === 'xtts'
                              ? ' (XTTS)'
                              : ''}
                        </span>
                      ) : (
                        <>
                          <span className="rounded-lg border border-amber-500/40 bg-amber-600/15 px-2 py-1 text-[11px] font-bold text-amber-200">
                            {cv.cloneStatus === 'not_configured'
                              ? 'الاستنساخ بانتظار إعداد الخدمة من الأدمن'
                              : cv.cloneStatus === 'error'
                                ? 'تعذر إنشاء الاستنساخ'
                                : 'الاستنساخ قيد الإعداد'}
                          </span>
                          <button
                            type="button"
                            disabled={activatingCloneId === cv.id}
                            onClick={() => void handleActivateClone(cv.id)}
                            className="min-h-[30px] rounded-lg bg-amber-500 px-2.5 py-1 text-[11px] font-bold text-black hover:bg-amber-400 disabled:opacity-50"
                          >
                            {activatingCloneId === cv.id
                              ? 'جاري التفعيل...'
                              : 'تفعيل الاستنساخ'}
                          </button>
                        </>
                      )}
                      {cv.cloneStatus === 'error' && cv.cloneError && (
                        <p className="w-full text-[11px] leading-relaxed text-red-300">
                          {cv.cloneError}
                        </p>
                      )}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}

          {/* 7 Built-in Egyptian Arabic Voices */}
          <div className="mt-4 space-y-2 max-h-72 overflow-y-auto pl-1">
            {builtinVoices.map((v) => (
              <div
                key={v.id}
                onClick={() => setDefaultVoiceId(v.id)}
                className={`flex cursor-pointer items-center justify-between gap-3 rounded-xl border p-2.5 transition ${
                  defaultVoiceId === v.id
                    ? 'border-purple-500 bg-purple-600/15'
                    : 'border-white/5 bg-[#07060B] hover:border-white/15'
                }`}
              >
                <div className="flex items-center gap-3 min-w-0">
                  <div
                    className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-gradient-to-br ${v.avatarTheme} text-sm font-bold text-white shadow`}
                  >
                    {v.name.charAt(0)}
                  </div>
                  <div className="min-w-0">
                    <p className="truncate text-xs font-bold text-white">
                      {v.name} · {v.roleLabel}
                    </p>
                    <p className="truncate text-[11px] text-zinc-400">
                      {v.description}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    void handlePreviewVoice(v.id);
                  }}
                  disabled={previewingVoiceId === v.id}
                  className="flex min-h-[34px] min-w-[34px] shrink-0 items-center justify-center rounded-lg border border-white/10 text-purple-300 hover:bg-purple-500/20"
                  title="معاينة"
                >
                  <Play className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
          </div>
        </section>
      </aside>

      {/* Main Studio Area */}
      <div className="min-w-0 space-y-6 lg:col-span-8">
        {studioAlert && (
          <div
            role="alert"
            className="rounded-xl border border-red-500/40 bg-red-950/40 px-4 py-3 text-sm text-red-200"
          >
            {studioAlert}
          </div>
        )}

        {/* Story & Duration Settings Card */}
        <section className="rounded-2xl border border-white/10 bg-[#100E18] p-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <input
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              className="min-w-[220px] flex-1 rounded-xl border border-white/10 bg-[#07060B] px-3.5 py-2 font-display text-base font-bold text-white focus:border-purple-500 focus:outline-none"
              placeholder="عنوان المشروع..."
            />
            <span className="text-xs text-zinc-400">{autoSaveLabel}</span>
          </div>

          {/* Story Prompt + Egyptian Voice Dictation */}
          <div className="mt-4">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <label className="text-sm font-semibold text-zinc-200">
                اكتب القصة أو المشهد (باللهجة المصرية)
              </label>
              <button
                type="button"
                onClick={handleToggleDictation}
                disabled={transcribing}
                className={`flex min-h-[40px] items-center gap-2 rounded-xl border px-3.5 py-1.5 text-xs font-bold transition whitespace-nowrap ${
                  dictating
                    ? 'border-red-500 bg-red-600/20 text-red-200'
                    : 'border-amber-500/40 bg-amber-500/10 text-amber-300 hover:bg-amber-500/20'
                }`}
              >
                {dictating ? (
                  <>
                    <Square className="h-3.5 w-3.5 fill-red-400" />
                    إيقاف الإملاء الصوتي
                  </>
                ) : (
                  <>
                    <Mic className="h-3.5 w-3.5" />
                    {transcribing
                      ? 'جاري تحويل كلامك لنص...'
                      : 'كتابة القصة بالصوت (إملاء مصري)'}
                  </>
                )}
              </button>
            </div>
            <textarea
              rows={5}
              value={storyText}
              onChange={(e) => setStoryText(e.target.value)}
              placeholder="احكي قصتك هنا مرة واحدة.. مثلاً: في ليلة شتا هادية في وسط البلد، سمعت خبط غريب على الباب، وأنا بتكلم بصوت واطي ورعب..."
              className="w-full rounded-xl border border-white/15 bg-[#07060B] p-4 text-sm leading-relaxed text-white placeholder:text-zinc-500 focus:border-purple-500 focus:outline-none"
            />
          </div>

          {/* Free Duration (minutes + seconds typed by the owner) + Format + Resolution + Toggles */}
          <div className="mt-5 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <div>
              <span className="block text-xs font-medium text-zinc-300">
                مدة الفيديو الكامل (اخترها بنفسك)
              </span>
              <div className="mt-1.5 flex items-center gap-1.5" dir="ltr">
                <input
                  type="text"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  dir="ltr"
                  value={durationMinText}
                  onChange={(e) =>
                    setDurationMinText(
                      toWesternDigits(e.target.value).replace(/[^0-9]/g, ''),
                    )
                  }
                  placeholder="5"
                  aria-label="الدقائق"
                  className="min-h-[42px] w-full min-w-0 rounded-xl border border-white/15 bg-[#07060B] px-3 text-center font-mono-num text-sm font-bold text-white focus:border-purple-500 focus:outline-none"
                />
                <span className="shrink-0 text-xs font-semibold text-zinc-300">
                  دقائق
                </span>
                <input
                  type="text"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  dir="ltr"
                  value={durationSecText}
                  onChange={(e) =>
                    setDurationSecText(
                      toWesternDigits(e.target.value).replace(/[^0-9]/g, ''),
                    )
                  }
                  placeholder="0"
                  aria-label="الثواني"
                  className="min-h-[42px] w-full min-w-0 rounded-xl border border-white/15 bg-[#07060B] px-3 text-center font-mono-num text-sm font-bold text-white focus:border-purple-500 focus:outline-none"
                />
                <span className="shrink-0 text-xs font-semibold text-zinc-300">
                  ثوانٍ
                </span>
              </div>
              {durationError ? (
                <p className="mt-1.5 text-[11px] font-semibold text-red-400">
                  {durationError}
                </p>
              ) : (
                <p className="mt-1.5 text-[11px] text-zinc-400">
                  المدة المختارة: {formatDurationSec(durationTotalSec)}
                </p>
              )}
            </div>

            <div>
              <label className="block text-xs font-medium text-zinc-300">
                المقاس (Aspect Ratio)
              </label>
              <select
                value={aspectRatio}
                onChange={(e) =>
                  setAspectRatio(e.target.value as '9:16' | '16:9' | '1:1')
                }
                className="mt-1.5 w-full min-h-[42px] rounded-xl border border-white/15 bg-[#07060B] px-3 text-xs font-semibold text-white"
              >
                <option value="9:16">9:16 (تيك توك / ريلز / شورتس)</option>
                <option value="16:9">16:9 (يوتيوب عرضي)</option>
                <option value="1:1">1:1 (مربع)</option>
              </select>
            </div>

            <div>
              <label className="block text-xs font-medium text-zinc-300">
                الجودة (Resolution)
              </label>
              <select
                value={resolution}
                onChange={(e) =>
                  setResolution(e.target.value as '360p' | '720p' | '1080p')
                }
                className="mt-1.5 w-full min-h-[42px] rounded-xl border border-white/15 bg-[#07060B] px-3 font-mono-num text-xs font-semibold text-white"
              >
                <option value="360p">360p (سريع)</option>
                <option value="720p">720p HD</option>
                <option value="1080p">1080p Full HD</option>
              </select>
            </div>

            <div>
              <label className="block text-xs font-medium text-zinc-300">
                نوع القصة والموسيقى
              </label>
              <select
                value={genre}
                onChange={(e) => setGenre(e.target.value)}
                className="mt-1.5 w-full min-h-[42px] rounded-xl border border-white/15 bg-[#07060B] px-3 text-xs font-semibold text-white"
              >
                {GENRES.map((g) => (
                  <option key={g} value={g}>
                    {g}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-xs font-medium text-zinc-300">
                تحريك الراوي
              </label>
              <select
                value={narratorAnimationMode}
                onChange={(e) =>
                  setNarratorAnimationMode(
                    e.target.value as 'lipsync' | 'acting',
                  )
                }
                className="mt-1.5 w-full min-h-[42px] rounded-xl border border-white/15 bg-[#07060B] px-3 text-xs font-semibold text-white"
              >
                <option value="lipsync">تحريك الشفايف (الأسرع)</option>
                <option value="acting">
                  تمثيل كامل (حركة جسم وإيد وتعبيرات — أبطأ)
                </option>
              </select>
              {narratorAnimationMode === 'acting' && (
                <p className="mt-1.5 text-[11px] leading-relaxed text-amber-300/90">
                  الراوي هيمثّل بجسمه وإيده مع مزامنة الشفايف على الصوت.
                  لو خدمة التمثيل مش مُعدّة أو وقفت، المشهد بيكمل بتحريك
                  الشفايف وبيتعلّم بكده.
                </p>
              )}
            </div>
          </div>

          <div className="mt-4 flex flex-wrap items-center justify-between gap-4 border-t border-white/10 pt-4">
            <div className="flex flex-wrap items-center gap-5">
              <label className="flex cursor-pointer items-center gap-2 text-xs font-medium text-zinc-200">
                <input
                  type="checkbox"
                  checked={captionsEnabled}
                  onChange={(e) => setCaptionsEnabled(e.target.checked)}
                  className="h-4 w-4 accent-purple-500"
                />
                ترجمة عربية تلقائية على الفيديو
              </label>
              <label className="flex cursor-pointer items-center gap-2 text-xs font-medium text-zinc-200">
                <input
                  type="checkbox"
                  checked={musicEnabled}
                  onChange={(e) => setMusicEnabled(e.target.checked)}
                  className="h-4 w-4 accent-amber-500"
                />
                موسيقى خلفية (تنخفض تلقائياً وقت الكلام)
              </label>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={handleGenerateScenesFromStory}
                disabled={generatingScript}
                className="flex min-h-[44px] items-center gap-2 rounded-xl border border-purple-500/50 bg-purple-600/20 px-4 py-2 text-xs font-bold text-purple-200 hover:bg-purple-600/30 disabled:opacity-50 whitespace-nowrap"
              >
                <Wand2 className="h-4 w-4" />
                {generatingScript
                  ? 'جاري كتابة القصة بالعامية المصرية...'
                  : 'تجهيز القصة والمشاهد تلقائياً'}
              </button>

              <button
                type="button"
                onClick={() => handleStartFullRender()}
                disabled={renderStatus === 'rendering' || scenes.length === 0}
                className="flex min-h-[44px] items-center gap-2 rounded-xl bg-gradient-to-l from-purple-600 to-amber-500 px-5 py-2 text-xs font-bold text-white shadow-lg hover:opacity-95 disabled:opacity-50 whitespace-nowrap"
              >
                <Film className="h-4 w-4" />
                {renderStatus === 'failed'
                  ? 'استكمال من آخر مشهد ناجح'
                  : 'إنتاج الفيديو الكامل (MP4)'}
              </button>
            </div>
          </div>
        </section>

        {/* Unified Overall Video Progress Bar & Final MP4 Output Player */}
        {(renderStatus === 'rendering' ||
          renderStatus === 'failed' ||
          outputVideoBlobUrl) && (
          <section className="rounded-2xl border border-purple-500/30 bg-[#100E18] p-6 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="font-display text-base font-bold text-white">
                  تقدّم إنتاج الفيديو الكامل ({formatDurationSec(durationTotalSec)})
                </h3>
                <p className="mt-0.5 text-xs text-zinc-300">{renderStage}</p>
              </div>
              <span className="font-mono-num text-lg font-bold text-amber-300">
                {renderProgress}%
              </span>
            </div>

            <div className="h-3 w-full overflow-hidden rounded-full bg-[#07060B] border border-white/10">
              <div
                className="h-full rounded-full bg-gradient-to-l from-amber-400 via-purple-500 to-fuchsia-500 transition-all duration-300"
                style={{ width: `${Math.max(4, renderProgress)}%` }}
              />
            </div>

            {renderError && (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-red-500/40 bg-red-950/35 px-4 py-3 text-xs text-red-200">
                <span>{renderError}</span>
                <button
                  type="button"
                  onClick={() => handleStartFullRender()}
                  className="flex min-h-[36px] items-center gap-1.5 rounded-lg bg-amber-500 px-3 py-1 font-bold text-black"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  استكمال الآن
                </button>
              </div>
            )}

            {!outputVideoBlobUrl && (
              <div className="flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  onClick={handleDownloadPartial}
                  className="flex min-h-[44px] items-center gap-2 rounded-xl border border-amber-500/40 bg-amber-600/15 px-4 py-2 text-xs font-bold text-amber-200 hover:bg-amber-600/25 whitespace-nowrap"
                >
                  <Download className="h-3.5 w-3.5" />
                  تحميل ما اكتمل حتى الآن
                </button>
                <span className="text-[11px] text-zinc-400">
                  بيجمع المشاهد الخالصة في فيديو واحد فوراً — الترجمة والموسيقى بتتضاف في النسخة النهائية بس.
                </span>
              </div>
            )}

            {outputVideoBlobUrl && (
              <div className="space-y-4 pt-2">
                <div className="overflow-hidden rounded-2xl border border-amber-500/30 bg-black flex justify-center">
                  <video
                    src={outputVideoBlobUrl}
                    controls
                    className="max-h-[460px] w-auto"
                  />
                </div>

                <div className="flex flex-wrap items-center gap-3">
                  <button
                    type="button"
                    onClick={handleDownloadMp4}
                    className="flex min-h-[46px] items-center gap-2 rounded-xl bg-amber-500 px-5 py-2.5 text-sm font-bold text-black hover:bg-amber-400 whitespace-nowrap"
                  >
                    <Download className="h-4 w-4" />
                    تحميل الفيديو MP4 على الجهاز
                  </button>

                  <button
                    type="button"
                    onClick={() => handleShareDirect('whatsapp')}
                    className="flex min-h-[44px] items-center gap-2 rounded-xl border border-emerald-500/40 bg-emerald-600/15 px-4 py-2 text-xs font-bold text-emerald-200 hover:bg-emerald-600/25 whitespace-nowrap"
                  >
                    <Share2 className="h-3.5 w-3.5" />
                    مشاركة واتساب
                  </button>

                  <button
                    type="button"
                    onClick={() => handleShareDirect('telegram')}
                    className="flex min-h-[44px] items-center gap-2 rounded-xl border border-sky-500/40 bg-sky-600/15 px-4 py-2 text-xs font-bold text-sky-200 hover:bg-sky-600/25 whitespace-nowrap"
                  >
                    <Share2 className="h-3.5 w-3.5" />
                    مشاركة تيليجرام
                  </button>

                  <button
                    type="button"
                    onClick={() => handleShareDirect('facebook')}
                    className="flex min-h-[44px] items-center gap-2 rounded-xl border border-blue-500/40 bg-blue-600/15 px-4 py-2 text-xs font-bold text-blue-200 hover:bg-blue-600/25 whitespace-nowrap"
                  >
                    <Share2 className="h-3.5 w-3.5" />
                    مشاركة فيسبوك
                  </button>
                </div>
              </div>
            )}
          </section>
        )}

        {/* «تسجيلي أنا» — full narration in the owner's own voice (v1.2.16) */}
        {scenes.length > 0 && (
          <section className="rounded-2xl border border-amber-500/25 bg-[#100E18] p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="font-display text-sm font-bold text-white">
                تسجيلي أنا — تعليق الفيديو كله بصوتك
              </h3>
              {activeProjectItem?.hasNarration && (
                <span className="rounded-lg border border-emerald-500/40 bg-emerald-600/15 px-2 py-1 text-[11px] font-bold text-emerald-200">
                  عندك تسجيل تعليق محفوظ — بيغطي{' '}
                  {activeProjectItem.narrationSegmentScenes?.length ?? 0} من{' '}
                  {scenes.length} مشهد
                </span>
              )}
            </div>
            <p className="text-xs leading-relaxed text-zinc-400">
              سجّل القصة كاملة بصوتك أو ارفع التسجيل، وسيتم تقسيمه على المشاهد
              تلقائياً حسب الوقفات بين كل مشهد والتالي (اترك وقفة واضحة ثانية
              أو أكثر بين المشاهد). المشاهد التي لا يصلها مقطع من تسجيلك
              تُروى بالصوت المختار لها كالمعتاد، ولكل مشهد على حدة يمكنك
              إرفاق تسجيل خاص به من بطاقة المشهد نفسها.
            </p>
            {narrationResult && (
              <div className="rounded-xl border border-emerald-500/40 bg-emerald-950/35 px-4 py-2.5 text-xs text-emerald-200">
                {narrationResult}
              </div>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <label className="flex min-h-[40px] cursor-pointer items-center gap-1.5 rounded-xl border border-amber-500/40 bg-amber-500/15 px-3.5 py-2 text-xs font-bold text-amber-200 hover:bg-amber-500/25">
                <Upload className="h-3.5 w-3.5" />
                {activeProjectItem?.hasNarration
                  ? 'استبدال تسجيل التعليق'
                  : 'رفع تسجيل التعليق الكامل'}
                <input
                  type="file"
                  accept="audio/*,.mp3,.wav,.m4a,.webm,.ogg"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void uploadNarration(f, f.name);
                    e.target.value = '';
                  }}
                />
              </label>
              {audioRecTarget?.type === 'narration' ? (
                <button
                  type="button"
                  onClick={stopAudioRecording}
                  className="flex min-h-[40px] items-center gap-1.5 rounded-xl border border-red-500/50 bg-red-950/30 px-3.5 py-2 text-xs font-bold text-red-200"
                >
                  <Square className="h-3.5 w-3.5 fill-red-400 text-red-400" />
                  إيقاف التسجيل (
                  <span className="font-mono-num">{audioRecSeconds}</span> ث)
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() =>
                    void startAudioRecording({ type: 'narration' }, (blob) =>
                      void uploadNarration(blob, 'narration.webm'),
                    )
                  }
                  className="flex min-h-[40px] items-center gap-1.5 rounded-xl border border-white/15 bg-[#07060B] px-3.5 py-2 text-xs font-bold text-zinc-200 hover:bg-white/5"
                >
                  <Mic className="h-3.5 w-3.5" />
                  تسجيل التعليق من الميكروفون
                </button>
              )}
              {narrationBusy && (
                <span className="text-xs text-amber-300">
                  جاري رفع التسجيل وتقسيمه على المشاهد...
                </span>
              )}
              {activeProjectItem?.hasNarration && !narrationBusy && (
                <button
                  type="button"
                  onClick={() => void removeNarration()}
                  className="flex min-h-[40px] items-center gap-1.5 rounded-xl border border-red-500/30 px-3 py-2 text-xs font-semibold text-red-300 hover:bg-red-500/10"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  حذف تسجيل التعليق
                </button>
              )}
            </div>
          </section>
        )}

        {/* Flow-Style Interactive Scene Cards */}
        <section className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="font-display text-lg font-bold text-white">
                محرر المشاهد التفاعلي ({scenes.length} مشهد)
              </h2>
              <p className="text-xs text-zinc-400">
                اسحب للترتيب، بدّل بين الراوي وB-Roll، واختر الصوت والنبرة أو أعد توليد أي مشهد لوحده
              </p>
            </div>
            <button
              type="button"
              onClick={() =>
                setScenes((prev) => [
                  ...prev,
                  {
                    id: `sc_${Date.now()}`,
                    order: prev.length,
                    type: 'narrator',
                    text: 'مشهد جديد باللهجة المصرية...',
                    tone: 'هادي',
                    voiceId: defaultVoiceId,
                    visualPrompt: 'الراوي يتفاعل مع المشهد',
                    durationSec: 8,
                    status: 'pending',
                  },
                ])
              }
              className="flex min-h-[40px] items-center gap-1.5 rounded-xl border border-white/15 bg-[#100E18] px-3.5 py-2 text-xs font-semibold text-white hover:bg-white/5 whitespace-nowrap"
            >
              <Plus className="h-3.5 w-3.5" />
              إضافة مشهد
            </button>
          </div>

          {scenes.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-white/15 bg-[#100E18] p-10 text-center">
              <p className="text-sm text-zinc-300">
                اكتب قصتك أو سجلها بالصوت في الأعلى، ثم اضغط على «تجهيز القصة والمشاهد تلقائياً» لتظهر بطاقات المشاهد كاملة هنا.
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              {scenes.map((scene, idx) => (
                <div
                  key={scene.id}
                  draggable
                  onDragStart={() => {
                    dragIdxRef.current = idx;
                  }}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={() => {
                    if (dragIdxRef.current !== null && dragIdxRef.current !== idx) {
                      moveScene(dragIdxRef.current, idx);
                    }
                    dragIdxRef.current = null;
                  }}
                  className="rounded-2xl border border-white/10 bg-[#100E18] p-4 transition hover:border-purple-500/40"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/5 pb-3">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className="font-mono-num font-bold text-amber-300">
                        #{idx + 1}
                      </span>
                      <span aria-hidden="true">·</span>
                      <select
                        value={scene.type}
                        onChange={(e) =>
                          setScenes((prev) =>
                            prev.map((item, i) =>
                              i === idx
                                ? {
                                    ...item,
                                    type: e.target.value as 'narrator' | 'broll',
                                  }
                                : item,
                            ),
                          )
                        }
                        className="rounded-lg border border-white/10 bg-[#07060B] px-2.5 py-1 text-xs font-semibold text-white"
                      >
                        <option value="narrator">الراوي يتكلم (Face Lock)</option>
                        <option value="broll">مشهد مصوّر (B-Roll)</option>
                      </select>

                      {scene.type === 'narrator' && (
                        <span
                          className={`rounded-lg border px-2 py-1 text-[11px] font-semibold ${
                            narratorAnimationMode === 'acting'
                              ? 'border-amber-500/40 bg-amber-500/10 text-amber-200'
                              : 'border-white/10 bg-white/5 text-zinc-300'
                          }`}
                          title="وضع تحريك الراوي لهذا المشروع"
                        >
                          {narratorAnimationMode === 'acting'
                            ? 'وضع الراوي: تمثيل كامل'
                            : 'وضع الراوي: تحريك الشفايف'}
                        </span>
                      )}
                      {scene.type === 'narrator' &&
                        (scene.usedProvider?.includes(
                          'acting-fallback-lipsync',
                        ) ||
                          scene.actingFallbackReason) && (
                          <span
                            className="rounded-lg border border-red-400/40 bg-red-500/10 px-2 py-1 text-[11px] font-semibold text-red-200"
                            title={scene.actingFallbackReason || undefined}
                          >
                            اتعمل بتحريك الشفايف (التمثيل لم يكتمل)
                            {scene.actingFallbackReason
                              ? ` — ${scene.actingFallbackReason}`
                              : ''}
                          </span>
                        )}
                      {scene.type === 'narrator' &&
                        scene.usedProvider?.includes('+acting-') && (
                          <span className="rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-2 py-1 text-[11px] font-semibold text-emerald-200">
                            تمثيل كامل ✓
                          </span>
                        )}

                      <select
                        value={scene.voiceId}
                        onChange={(e) =>
                          setScenes((prev) =>
                            prev.map((item, i) =>
                              i === idx ? { ...item, voiceId: e.target.value } : item,
                            ),
                          )
                        }
                        className="rounded-lg border border-white/10 bg-[#07060B] px-2.5 py-1 text-xs text-purple-200"
                      >
                        {allVoicesOptions.map((vo) => (
                          <option key={vo.id} value={vo.id}>
                            {vo.label}
                          </option>
                        ))}
                      </select>

                      <select
                        value={scene.tone}
                        onChange={(e) =>
                          setScenes((prev) =>
                            prev.map((item, i) =>
                              i === idx
                                ? { ...item, tone: e.target.value as VoiceTone }
                                : item,
                            ),
                          )
                        }
                        className="rounded-lg border border-white/10 bg-[#07060B] px-2.5 py-1 text-xs text-amber-200"
                      >
                        {tones.map((t) => (
                          <option key={t} value={t}>
                            نبرة: {t}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className="flex items-center gap-1">
                      <span className="ml-2 text-[11px] text-zinc-400">
                        {scene.status === 'done'
                          ? 'مكتمل'
                          : scene.status === 'rendering'
                            ? 'جاري التجهيز...'
                            : 'جاهز'}
                      </span>
                      <button
                        type="button"
                        onClick={() => moveScene(idx, idx - 1)}
                        disabled={idx === 0}
                        className="flex min-h-[32px] min-w-[32px] items-center justify-center rounded-lg text-zinc-400 hover:bg-white/10 disabled:opacity-30"
                        title="تحريك لأعلى"
                      >
                        <ArrowUp className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => moveScene(idx, idx + 1)}
                        disabled={idx === scenes.length - 1}
                        className="flex min-h-[32px] min-w-[32px] items-center justify-center rounded-lg text-zinc-400 hover:bg-white/10 disabled:opacity-30"
                        title="تحريك لأسفل"
                      >
                        <ArrowDown className="h-3.5 w-3.5" />
                      </button>
                      {activeProjectId && (
                        <button
                          type="button"
                          onClick={() => handleStartFullRender(idx)}
                          className="flex min-h-[32px] items-center gap-1 rounded-lg border border-purple-500/30 px-2 py-1 text-[11px] font-semibold text-purple-200 hover:bg-purple-500/20 whitespace-nowrap"
                          title="إعادة توليد هذا المشهد فقط"
                        >
                          <RefreshCw className="h-3 w-3" />
                          إعادة المشهد
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() =>
                          setScenes((prev) => prev.filter((_, i) => i !== idx))
                        }
                        className="flex min-h-[32px] min-w-[32px] items-center justify-center rounded-lg text-red-400 hover:bg-red-500/15"
                        title="حذف المشهد"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>

                  <div className="mt-3 grid gap-3 md:grid-cols-12">
                    <div className="md:col-span-8 space-y-2">
                      <textarea
                        rows={2}
                        value={scene.text}
                        onChange={(e) =>
                          setScenes((prev) =>
                            prev.map((item, i) =>
                              i === idx ? { ...item, text: e.target.value } : item,
                            ),
                          )
                        }
                        className="w-full rounded-xl border border-white/10 bg-[#07060B] p-2.5 text-sm text-white focus:border-purple-500 focus:outline-none"
                      />
                      {scene.type === 'broll' && (
                        <input
                          type="text"
                          value={scene.visualPrompt}
                          onChange={(e) =>
                            setScenes((prev) =>
                              prev.map((item, i) =>
                                i === idx
                                  ? { ...item, visualPrompt: e.target.value }
                                  : item,
                              ),
                            )
                          }
                          placeholder="وصف المشهد البصري (لتحويله لصورة ثم فيديو متحرك)..."
                          className="w-full rounded-xl border border-white/10 bg-[#07060B] px-3 py-2 text-xs text-zinc-300 focus:border-purple-500 focus:outline-none"
                        />
                      )}

                      {/* «صوت المشهد من تسجيلي» (v1.2.16 B1) */}
                      <div className="flex flex-wrap items-center gap-1.5 pt-1">
                        {scene.customAudioPath ? (
                          <>
                            <span className="rounded-lg border border-emerald-500/40 bg-emerald-600/15 px-2 py-1 text-[11px] font-bold text-emerald-200">
                              صوت المشهد من تسجيلي
                              {scene.customAudioName
                                ? ` — ${scene.customAudioName}`
                                : ''}
                            </span>
                            <button
                              type="button"
                              disabled={sceneAudioBusyIdx === idx}
                              onClick={() => void removeSceneAudio(idx)}
                              className="flex min-h-[30px] items-center gap-1 rounded-lg border border-red-500/30 px-2 py-1 text-[11px] font-semibold text-red-300 hover:bg-red-500/10 disabled:opacity-50"
                            >
                              <Trash2 className="h-3 w-3" />
                              حذف التسجيل
                            </button>
                          </>
                        ) : (
                          <>
                            <label className="flex min-h-[30px] cursor-pointer items-center gap-1 rounded-lg border border-amber-500/35 bg-amber-500/10 px-2 py-1 text-[11px] font-semibold text-amber-200 hover:bg-amber-500/20">
                              <Upload className="h-3 w-3" />
                              صوت المشهد من تسجيلي
                              <input
                                type="file"
                                accept="audio/*,.mp3,.wav,.m4a,.webm,.ogg"
                                className="hidden"
                                onChange={(e) => {
                                  const f = e.target.files?.[0];
                                  if (f) void uploadSceneAudio(idx, f, f.name);
                                  e.target.value = '';
                                }}
                              />
                            </label>
                            {audioRecTarget?.type === 'scene' &&
                            audioRecTarget.idx === idx ? (
                              <button
                                type="button"
                                onClick={stopAudioRecording}
                                className="flex min-h-[30px] items-center gap-1 rounded-lg border border-red-500/50 bg-red-950/30 px-2 py-1 text-[11px] font-bold text-red-200"
                              >
                                <Square className="h-3 w-3 fill-red-400 text-red-400" />
                                إيقاف (
                                <span className="font-mono-num">
                                  {audioRecSeconds}
                                </span>{' '}
                                ث)
                              </button>
                            ) : (
                              <button
                                type="button"
                                onClick={() =>
                                  void startAudioRecording(
                                    { type: 'scene', idx },
                                    (blob) =>
                                      void uploadSceneAudio(
                                        idx,
                                        blob,
                                        'scene_recording.webm',
                                      ),
                                  )
                                }
                                className="flex min-h-[30px] items-center gap-1 rounded-lg border border-white/15 bg-[#07060B] px-2 py-1 text-[11px] font-semibold text-zinc-300 hover:bg-white/5"
                              >
                                <Mic className="h-3 w-3" />
                                تسجيل صوت المشهد
                              </button>
                            )}
                            {sceneAudioBusyIdx === idx && (
                              <span className="text-[11px] text-amber-300">
                                جاري الحفظ...
                              </span>
                            )}
                            {!scene.customAudioPath &&
                              activeProjectItem?.narrationSegmentScenes?.includes(
                                idx,
                              ) && (
                                <span className="text-[11px] text-zinc-400">
                                  (هذا المشهد مشمول بمقطع من تسجيل التعليق الكامل)
                                </span>
                              )}
                          </>
                        )}
                      </div>
                    </div>

                    <div className="md:col-span-4 flex flex-col justify-between gap-2">
                      {scene.type === 'broll' ? (
                        <div className="space-y-2">
                          {scene.imageUrl && (
                            <img
                              src={scene.imageUrl}
                              alt={`معاينة مشهد ${idx + 1}`}
                              className="h-24 w-full rounded-xl object-cover border border-white/10"
                            />
                          )}
                          <div className="grid grid-cols-2 gap-1.5">
                            <button
                              type="button"
                              onClick={() => handleGenerateSceneBRollImage(idx)}
                              disabled={generatingImgSceneIdx === idx}
                              className="flex min-h-[36px] items-center justify-center gap-1 rounded-lg bg-purple-600/20 border border-purple-500/40 px-2 py-1 text-[11px] font-semibold text-purple-200 hover:bg-purple-600/30"
                            >
                              <Wand2 className="h-3 w-3" />
                              {generatingImgSceneIdx === idx
                                ? 'جاري...'
                                : 'توليد صورة'}
                            </button>
                            <label className="flex min-h-[36px] cursor-pointer items-center justify-center gap-1 rounded-lg border border-white/15 bg-[#07060B] px-2 py-1 text-[11px] font-semibold text-zinc-300 hover:bg-white/5">
                              <ImagePlus className="h-3 w-3" />
                              رفع صورة
                              <input
                                type="file"
                                accept="image/*"
                                onChange={(e) => handleUploadSceneImage(idx, e)}
                                className="hidden"
                              />
                            </label>
                          </div>
                        </div>
                      ) : (
                        <div className="flex h-full items-center justify-center rounded-xl border border-white/10 bg-[#07060B] p-3 text-center text-xs text-zinc-400">
                          {hasNarratorImage
                            ? 'ملامح الراوي مقفولة وتتحرك الشفايف والعيون مع الصوت'
                            : 'ارفع صورة الراوي لتفعيل تحريك الوجه'}
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>

      <VoiceStudioModal
        isOpen={showVoiceModal}
        onClose={() => setShowVoiceModal(false)}
        onSaved={(newVoice) => {
          setCustomVoices((prev) => [newVoice, ...prev]);
          setDefaultVoiceId(newVoice.id);
        }}
      />
    </div>
  );
};
