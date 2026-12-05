import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  type FaceLockProfile,
  type GeneratedScene,
  generateBRollVisualImage,
  probeMediaDurationSec,
  synthesizeEgyptianSpeechWav,
  verifyFaceIdentityConsistency,
} from './aiEngine.ts';
import { decryptBuffer, encryptBuffer } from './crypto.ts';
import {
  describeProviderError,
  logProviderError,
  upstreamReasonShort,
} from './providerErrors.ts';
import {
  assertPathInside,
  createNotification,
  db,
  NARRATIONS_DIR,
  RENDERS_DIR,
  UPLOADS_DIR,
} from './db.ts';
import { serviceKeyStatus } from './serviceKeys.ts';
import { cloneEngineStatus } from './voiceClone.ts';
import {
  actingEngineConfigured,
  actingTimeoutMs,
  buildActingNegativePrompt,
  buildActingPrompt,
  extendClipPingPong,
  generateActingClip,
  type NarratorAnimationMode,
} from './actingEngine.ts';

const execFileAsync = promisify(execFile);

/**
 * v1.1.3 loud-failure design: a render must NEVER silently degrade into a
 * fake "successful" video. The still-photo overlay animator is kept only
 * as an explicit opt-in (server env DVA_ALLOW_OVERLAY_FALLBACK=1, set by
 * the owner on the host); by default a narrator scene that SadTalker /
 * EchoMimic / Wav2Lip could not really animate aborts the whole render.
 */
export function overlayFallbackAllowed(): boolean {
  return process.env.DVA_ALLOW_OVERLAY_FALLBACK?.trim() === '1';
}

export function formatDurationArabic(totalSec: number): string {
  const s = Math.max(0, Math.round(totalSec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  if (m > 0 && r > 0) return `${m} دقائق و${r} ثانية`;
  if (m > 0) return `${m} دقائق`;
  return `${r} ثانية`;
}

/**
 * Pre-flight key/capability check, run BEFORE a render starts (endpoint
 * and again inside the worker). Returns a clear Arabic error naming the
 * missing piece, or null when the render may proceed. A render refused
 * here is never queued and never charges the video balance.
 */
export function getRenderPreflightError(project: {
  scenes_json: string;
  narrator_image_path: string | null;
}): string | null {
  let scenes: GeneratedScene[] = [];
  try {
    scenes = JSON.parse(project.scenes_json || '[]') as GeneratedScene[];
  } catch {
    scenes = [];
  }
  if (!Array.isArray(scenes) || scenes.length === 0) return null;

  const keys = serviceKeyStatus();
  if (!keys.GEMINI_API_KEY) {
    return 'مفتاح Gemini غير مُدخل — ادخله من لوحة المالك (الأدمن) قبل بدء إنتاج الفيديو.';
  }

  // v1.2.16: a scene narrated by the owner's CLONE voice («صوتي
  // المستنسخ») can only render when a cloning engine is configured —
  // refuse up front with the honest reason instead of failing mid-way.
  const usedVoiceIds = [...new Set(scenes.map((s) => s.voiceId).filter(Boolean))];
  const cloneVoiceIds = usedVoiceIds.filter((id) => id.startsWith('cv_'));
  if (cloneVoiceIds.length > 0 && !cloneEngineStatus().any) {
    for (const voiceId of cloneVoiceIds) {
      const row = db
        .prepare('SELECT kind FROM custom_voices WHERE id = ?')
        .get(voiceId) as { kind: string } | undefined;
      if (row?.kind === 'clone') {
        return 'مشاهد تستخدم «صوتك المستنسخ» لكن خدمة الاستنساخ غير مُعدّة — ادخل مفتاح ElevenLabs أو رابط خدمة XTTS من لوحة المالك (الأدمن) ثم فعّل الاستنساخ من مكتبة الأصوات.';
      }
    }
  }

  const hasNarratorScenes = scenes.some((s) => s.type === 'narrator');
  if (hasNarratorScenes) {
    if (!project.narrator_image_path) {
      return 'مشاهد الراوي تحتاج صورة الراوي — ارفع صورة الراوي في المشروع قبل بدء الإنتاج.';
    }
    if (
      !overlayFallbackAllowed() &&
      !keys.HF_TOKEN &&
      !keys.REPLICATE_API_TOKEN &&
      !keys.WAV2LIP_API_URL
    ) {
      return 'مفتاح تحريك الراوي (SadTalker) غير مُدخل — ادخل HF_TOKEN أو REPLICATE_API_TOKEN من لوحة المالك (الأدمن) قبل بدء الإنتاج.';
    }
  }
  return null;
}

/**
 * Non-blocking pre-flight WARNINGS (v1.2.17). Unlike
 * getRenderPreflightError these never refuse a render: «وضع التمثيل
 * الكامل» without a configured acting service still renders — every
 * narrator scene falls back to lip-sync and is VISIBLY marked as such
 * (scene provider tag + a notification) — but the owner is told up
 * front, in Arabic, that this will happen and why.
 */
export function getRenderPreflightWarnings(project: {
  scenes_json: string;
  narrator_animation_mode?: string | null;
}): string[] {
  if (project.narrator_animation_mode !== 'acting') return [];
  let scenes: GeneratedScene[] = [];
  try {
    scenes = JSON.parse(project.scenes_json || '[]') as GeneratedScene[];
  } catch {
    scenes = [];
  }
  if (!scenes.some((s) => s.type === 'narrator')) return [];
  if (actingEngineConfigured()) return [];
  return [
    'وضع «التمثيل الكامل» مفعّل في هذا المشروع لكن خدمة التمثيل غير مُعدّة (رابط ACTING_API_URL فارغ في لوحة المالك) — ستُنتج مشاهد الراوي بتحريك الشفايف وستُعلَّم بذلك في كل مشهد حتى تُدخل رابط الخدمة.',
  ];
}

/** Strict final-file probe: real duration + whether an audio stream exists. */
async function probeFinalVideo(
  filePath: string,
): Promise<{ durationSec: number | null; hasAudio: boolean }> {
  try {
    const { stdout } = await execFileAsync('ffprobe', [
      '-v',
      'error',
      '-show_entries',
      'format=duration:stream=codec_type',
      '-of',
      'json',
      filePath,
    ]);
    const parsed = JSON.parse(stdout) as {
      format?: { duration?: string };
      streams?: Array<{ codec_type?: string }>;
    };
    const dur = parseFloat(parsed.format?.duration || '');
    return {
      durationSec: Number.isFinite(dur) && dur > 0 ? dur : null,
      hasAudio: (parsed.streams || []).some((s) => s.codec_type === 'audio'),
    };
  } catch {
    return { durationSec: null, hasAudio: false };
  }
}

/** ffprobe check for a real VIDEO stream + duration (animator results). */
async function probeVideoStream(
  filePath: string,
): Promise<{ durationSec: number | null; hasVideo: boolean }> {
  try {
    const { stdout } = await execFileAsync('ffprobe', [
      '-v',
      'error',
      '-show_entries',
      'format=duration:stream=codec_type',
      '-of',
      'json',
      filePath,
    ]);
    const parsed = JSON.parse(stdout) as {
      format?: { duration?: string };
      streams?: Array<{ codec_type?: string }>;
    };
    const dur = parseFloat(parsed.format?.duration || '');
    return {
      durationSec: Number.isFinite(dur) && dur > 0 ? dur : null,
      hasVideo: (parsed.streams || []).some((s) => s.codec_type === 'video'),
    };
  } catch {
    return { durationSec: null, hasVideo: false };
  }
}

/**
 * Animator acceptance hardening (v1.2.6): a downloaded "video" buffer is
 * accepted ONLY if ffprobe proves it is a real video (a video stream is
 * present AND the duration is at least 1s). A previous Space answered
 * HTTP 200 with an HTML page that passed the old >10 KB size check and
 * was nearly shipped as the narrator clip — size alone is not proof.
 * Returns the buffer when verified, null (logged) otherwise so the
 * animator chain moves on to the next provider.
 */
async function acceptAnimatorBuffer(
  buf: Buffer,
  label: string,
): Promise<Buffer | null> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dva-anim-'));
  const tmpPath = path.join(tmpDir, 'candidate.mp4');
  try {
    fs.writeFileSync(tmpPath, buf);
    const probe = await probeVideoStream(tmpPath);
    if (probe.hasVideo && probe.durationSec !== null && probe.durationSec >= 1) {
      return buf;
    }
    console.error(
      `[animator] ${label} result rejected by ffprobe verification ` +
        `(hasVideo=${probe.hasVideo}, durationSec=${probe.durationSec}) — continuing the chain`,
    );
    return null;
  } catch (err) {
    logProviderError(`animator result verification (${label})`, err);
    return null;
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore temp cleanup errors
    }
  }
}

/** Freeze-pad a too-short scene clip (last frame + silence) to its planned duration. */
async function padClipToDuration(
  clipPath: string,
  plannedSec: number,
): Promise<number> {
  const tmpPath = `${clipPath}.pad.mp4`;
  await execFileAsync('ffmpeg', [
    '-y',
    '-i',
    clipPath,
    '-vf',
    `tpad=stop_mode=clone:stop_duration=${plannedSec.toFixed(2)}`,
    '-af',
    `apad=whole_dur=${plannedSec.toFixed(2)}`,
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '23',
    '-c:a',
    'aac',
    '-b:a',
    '128k',
    '-t',
    plannedSec.toFixed(2),
    tmpPath,
  ]);
  fs.renameSync(tmpPath, clipPath);
  return probeMediaDurationSec(clipPath);
}

/**
 * Motion self-check (v1.1.3): compare frames at 20% and 80% of a finished
 * scene clip via SSIM. A clip whose frames are (near-)identical is a
 * frozen still, not a video — the owner's test render shipped static
 * frames as "video", so this check makes that outcome impossible to
 * deliver silently. Returns true when real motion is present.
 */
async function clipHasRealMotion(
  clipPath: string,
  durationSec: number,
  workDir: string,
): Promise<boolean> {
  if (durationSec < 2) return true;
  const tag = path.basename(clipPath, '.mp4');
  const frameA = path.join(workDir, `motion_${tag}_a.png`);
  const frameB = path.join(workDir, `motion_${tag}_b.png`);
  try {
    for (const [at, out] of [
      [durationSec * 0.2, frameA],
      [durationSec * 0.8, frameB],
    ] as Array<[number, string]>) {
      await execFileAsync('ffmpeg', [
        '-y',
        '-ss',
        at.toFixed(2),
        '-i',
        clipPath,
        '-frames:v',
        '1',
        out,
      ]);
    }
    const { stderr } = await execFileAsync('ffmpeg', [
      '-i',
      frameA,
      '-i',
      frameB,
      '-filter_complex',
      'ssim',
      '-f',
      'null',
      '-',
    ]);
    const match = /All:([0-9.]+)/.exec(stderr);
    if (!match) return true; // measurement unavailable — do not block on it
    return Number.parseFloat(match[1]) < 0.999;
  } catch {
    return true; // measurement failed — duration/audio checks still guard
  } finally {
    for (const f of [frameA, frameB]) {
      if (fs.existsSync(f)) fs.unlinkSync(f);
    }
  }
}

let xfadeSupportCache: boolean | null = null;
/** xfade exists only in ffmpeg >= 4.4; the live instance runs ffmpeg 4.2. */
async function ffmpegHasXfadeFilter(): Promise<boolean> {
  if (xfadeSupportCache !== null) return xfadeSupportCache;
  try {
    const { stdout } = await execFileAsync('ffmpeg', ['-hide_banner', '-filters']);
    xfadeSupportCache = /\bxfade\s/.test(stdout);
  } catch {
    xfadeSupportCache = false;
  }
  return xfadeSupportCache;
}

export function saveEncryptedUpload(
  ownerCodeId: string,
  buffer: Buffer,
  ext = 'png',
): string {
  const filename = `${ownerCodeId}_${crypto.randomUUID()}.${ext}`;
  const target = assertPathInside(UPLOADS_DIR, path.join(UPLOADS_DIR, `${filename}.enc`));
  fs.writeFileSync(target, encryptBuffer(buffer));
  return target;
}

export function loadDecryptedUpload(encPath: string): Buffer {
  const safePath = assertPathInside(UPLOADS_DIR, encPath);
  return decryptBuffer(fs.readFileSync(safePath));
}

export function getResolutionDimensions(
  aspectRatio: '9:16' | '16:9' | '1:1',
  resolution: '360p' | '720p' | '1080p',
): { w: number; h: number } {
  const base = resolution === '1080p' ? 1080 : resolution === '720p' ? 720 : 360;
  if (aspectRatio === '9:16') {
    const w = base;
    const h = Math.round((base * 16) / 9 / 2) * 2;
    return { w, h };
  }
  if (aspectRatio === '1:1') {
    return { w: base, h: base };
  }
  const h = base;
  const w = Math.round((base * 16) / 9 / 2) * 2;
  return { w, h };
}

/**
 * Extracts active mouth-open speech intervals from a 24kHz mono 16-bit WAV buffer.
 * Returns arrays of time ranges for medium mouth open vs wide mouth open.
 */
function extractSpeechMouthIntervals(
  wavPath: string,
  maxIntervals = 45,
): { midRanges: Array<[number, number]>; wideRanges: Array<[number, number]> } {
  const buf = fs.readFileSync(wavPath);
  const pcm = buf.length > 44 ? buf.subarray(44) : buf;
  const sampleRate = 24000;
  const windowSamples = Math.floor(sampleRate * 0.08); // 80ms frame analysis
  const midRanges: Array<[number, number]> = [];
  const wideRanges: Array<[number, number]> = [];

  let currentMidStart: number | null = null;
  let currentWideStart: number | null = null;
  const totalWindows = Math.floor(pcm.length / 2 / windowSamples);

  for (let w = 0; w < totalWindows; w++) {
    let sumSq = 0;
    const offset = w * windowSamples * 2;
    for (let i = 0; i < windowSamples; i++) {
      const sample = pcm.readInt16LE(offset + i * 2) / 32768;
      sumSq += sample * sample;
    }
    const rms = Math.sqrt(sumSq / windowSamples);
    const tStart = Number((w * 0.08).toFixed(2));
    const tEnd = Number(((w + 1) * 0.08).toFixed(2));

    const isWide = rms > 0.095;
    const isMid = rms > 0.028 && !isWide;

    if (isWide) {
      if (currentWideStart === null) currentWideStart = tStart;
    } else if (currentWideStart !== null) {
      wideRanges.push([currentWideStart, tStart]);
      currentWideStart = null;
    }

    if (isMid) {
      if (currentMidStart === null) currentMidStart = tStart;
    } else if (currentMidStart !== null) {
      midRanges.push([currentMidStart, tStart]);
      currentMidStart = null;
    }
  }

  if (currentWideStart !== null) {
    wideRanges.push([currentWideStart, Number((totalWindows * 0.08).toFixed(2))]);
  }
  if (currentMidStart !== null) {
    midRanges.push([currentMidStart, Number((totalWindows * 0.08).toFixed(2))]);
  }

  // Merge tiny gaps and cap count to keep FFmpeg expression fast & compact
  const mergeAndCap = (ranges: Array<[number, number]>) => {
    const merged: Array<[number, number]> = [];
    for (const r of ranges) {
      const prev = merged[merged.length - 1];
      if (prev && r[0] - prev[1] <= 0.1) {
        prev[1] = r[1];
      } else {
        merged.push([...r]);
      }
    }
    return merged.slice(0, maxIntervals);
  };

  return {
    midRanges: mergeAndCap(midRanges),
    wideRanges: mergeAndCap(wideRanges),
  };
}

function buildEnableExpr(ranges: Array<[number, number]>): string {
  if (ranges.length === 0) return '0';
  return ranges.map(([a, b]) => `between(t,${a},${b})`).join('+');
}

export async function createMouthAndBlinkOverlays(params: {
  workDir: string;
  width: number;
  height: number;
  faceLock: FaceLockProfile;
  skinToneHex: string;
}): Promise<{
  midMouthPng: string;
  wideMouthPng: string;
  blinkPng: string;
  mouthX: number;
  mouthY: number;
  leftEyeX: number;
  leftEyeY: number;
  rightEyeX: number;
  rightEyeY: number;
}> {
  const mw = Math.max(24, Math.round(params.faceLock.landmarks.mouthWidth * params.width));
  const mh = Math.max(16, Math.round(mw * 0.55));
  const ew = Math.max(16, Math.round(mw * 0.42));
  const eh = Math.max(8, Math.round(ew * 0.45));

  const midSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="${mw}" height="${mh}" viewBox="0 0 ${mw} ${mh}">
    <ellipse cx="${mw / 2}" cy="${mh / 2}" rx="${mw * 0.38}" ry="${mh * 0.25}" fill="#2b0c12" fill-opacity="0.72"/>
    <path d="M ${mw * 0.16} ${mh * 0.46} Q ${mw * 0.5} ${mh * 0.34} ${mw * 0.84} ${mh * 0.46}" stroke="#7c3840" stroke-width="2" fill="none" stroke-opacity="0.65"/>
  </svg>`;

  const wideSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="${mw}" height="${mh}" viewBox="0 0 ${mw} ${mh}">
    <ellipse cx="${mw / 2}" cy="${mh / 2}" rx="${mw * 0.42}" ry="${mh * 0.4}" fill="#24080d" fill-opacity="0.82"/>
    <rect x="${mw * 0.26}" y="${mh * 0.25}" width="${mw * 0.48}" height="${mh * 0.18}" rx="3" fill="#f2ece8" fill-opacity="0.78"/>
    <ellipse cx="${mw / 2}" cy="${mh * 0.72}" rx="${mw * 0.24}" ry="${mh * 0.14}" fill="#9e4752" fill-opacity="0.72"/>
  </svg>`;

  const blinkSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="${ew}" height="${eh}" viewBox="0 0 ${ew} ${eh}">
    <ellipse cx="${ew / 2}" cy="${eh / 2}" rx="${ew * 0.46}" ry="${eh * 0.38}" fill="${params.skinToneHex || '#b67d5e'}" fill-opacity="0.88"/>
    <path d="M ${ew * 0.08} ${eh * 0.55} Q ${ew * 0.5} ${eh * 0.82} ${ew * 0.92} ${eh * 0.55}" stroke="#1a1215" stroke-width="2" fill="none"/>
  </svg>`;

  const midSvgPath = path.join(params.workDir, 'mouth_mid.svg');
  const wideSvgPath = path.join(params.workDir, 'mouth_wide.svg');
  const blinkSvgPath = path.join(params.workDir, 'eye_blink.svg');

  const midMouthPng = path.join(params.workDir, 'mouth_mid.png');
  const wideMouthPng = path.join(params.workDir, 'mouth_wide.png');
  const blinkPng = path.join(params.workDir, 'eye_blink.png');

  fs.writeFileSync(midSvgPath, midSvg, 'utf8');
  fs.writeFileSync(wideSvgPath, wideSvg, 'utf8');
  fs.writeFileSync(blinkSvgPath, blinkSvg, 'utf8');

  await Promise.all([
    execFileAsync('ffmpeg', ['-y', '-i', midSvgPath, midMouthPng]),
    execFileAsync('ffmpeg', ['-y', '-i', wideSvgPath, wideMouthPng]),
    execFileAsync('ffmpeg', ['-y', '-i', blinkSvgPath, blinkPng]),
  ]);

  const mouthX = Math.round(params.faceLock.landmarks.mouthCenter.x * params.width - mw / 2);
  const mouthY = Math.round(params.faceLock.landmarks.mouthCenter.y * params.height - mh / 2);
  const leftEyeX = Math.round(params.faceLock.landmarks.leftEye.x * params.width - ew / 2);
  const leftEyeY = Math.round(params.faceLock.landmarks.leftEye.y * params.height - eh / 2);
  const rightEyeX = Math.round(params.faceLock.landmarks.rightEye.x * params.width - ew / 2);
  const rightEyeY = Math.round(params.faceLock.landmarks.rightEye.y * params.height - eh / 2);

  return {
    midMouthPng,
    wideMouthPng,
    blinkPng,
    mouthX,
    mouthY,
    leftEyeX,
    leftEyeY,
    rightEyeX,
    rightEyeY,
  };
}

function formatAssTime(sec: number): string {
  const hrs = Math.floor(sec / 3600);
  const mins = Math.floor((sec % 3600) / 60);
  const secs = Math.floor(sec % 60);
  const cs = Math.floor((sec - Math.floor(sec)) * 100);
  return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function buildArabicAssSubtitles(
  segments: Array<{ startSec: number; endSec: number; text: string }>,
  width: number,
  height: number,
): string {
  const fontSize = Math.max(20, Math.round(width * 0.044));
  const marginV = Math.max(36, Math.round(height * 0.09));
  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: ${width}
PlayResY: ${height}
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: ArabicCaption,Noto Sans Arabic,${fontSize},&H00FFFFFF,&H0000D7FF,&H0012081E,&H8807060B,-1,0,0,0,100,100,0,0,1,3,1,2,28,28,${marginV},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;

  const lines = segments.map((seg) => {
    const cleanText = seg.text
      .replace(/[a-zA-Z]{2,}/g, '')
      .replace(/\r?\n/g, ' ')
      .trim();
    return `Dialogue: 0,${formatAssTime(seg.startSec)},${formatAssTime(seg.endSec)},ArabicCaption,,0,0,0,,${cleanText}`;
  });

  return header + lines.join('\n') + '\n';
}

async function generateMoodBackgroundMusic(
  genre: string,
  durationSec: number,
  outMusicWav: string,
): Promise<void> {
  const safeDur = Math.max(5, Math.ceil(durationSec) + 2);
  let synthExpr = `sine=frequency=110:duration=${safeDur},tremolo=f=0.4:d=0.4`;
  if (genre === 'رعب' || genre === 'غموض وإثارة') {
    synthExpr = `sine=frequency=73.4:duration=${safeDur},aecho=0.8:0.88:240:0.45,lowpass=f=420`;
  } else if (genre === 'كوميدي') {
    synthExpr = `sine=frequency=220:duration=${safeDur},tremolo=f=3.2:d=0.5,lowpass=f=850`;
  } else {
    synthExpr = `sine=frequency=130.8:duration=${safeDur},aecho=0.6:0.75:180:0.35,lowpass=f=600`;
  }

  await execFileAsync('ffmpeg', [
    '-y',
    '-f',
    'lavfi',
    '-i',
    synthExpr,
    '-af',
    'volume=0.14',
    '-ac',
    '1',
    '-ar',
    '24000',
    outMusicWav,
  ]);
}

/**
 * FREE talking-head animation through public Hugging Face Spaces.
 *
 * Four free Gradio Spaces are tried in order:
 *  0) pragnakalp/Wav2lip-ZeroGPU — Wav2Lip lip-sync Space, Gradio
 *     4.29.0, protocol PROVEN live end-to-end 2026-12-03 (real job:
 *     upload -> queue/join -> queue/data SSE -> .url download returned
 *     a real h264 720x1280 video). Endpoint fn_index 0 ("run_infrence")
 *     takes exactly [image, audio] and returns one video FileData.
 *     PRIMARY animator since v1.2.6 — every SadTalker Space below has
 *     failed server-side or refuses its result downloads.
 *     https://huggingface.co/spaces/pragnakalp/Wav2lip-ZeroGPU
 *  1) akin23/SadTalker-API — purpose-built SadTalker API Space, Gradio
 *     5.25.2, verified live against the HF API and its own
 *     /gradio_api/info on 2026-12-03 (runtime RUNNING). Named endpoint
 *     /predict takes exactly [source_image, driven_audio] and returns
 *     one VideoData object {video, subtitles}. Standard Gradio 5 queue
 *     protocol: /gradio_api/upload -> /gradio_api/queue/predict ->
 *     /gradio_api/queue/data (SSE). This is the PRIMARY animator since
 *     v1.2.3 — the two older Spaces below now fail server-side.
 *     https://huggingface.co/spaces/akin23/SadTalker-API
 *  2) kevinwang676/SadTalker — classic SadTalker (head, eyes and lips move
 *     together), Gradio 3.37. The queue API (/queue/join) is gone on
 *     current HF hosting (404 on both prefixes, probed 2026-12-03), so
 *     after the /upload calls it uses the synchronous predict endpoint:
 *     POST /api/predict/ {data, fn_index: 0} (with a one-time retry
 *     against /run/predict on 404/405) and downloads data[0] via /file/.
 *     Inputs: [source_image, driven_audio,
 *     preprocess 'crop', still_mode false, gfpgan false, batch_size 2,
 *     resolution 256, pose_style 0] -> [generated video].
 *     https://huggingface.co/spaces/kevinwang676/SadTalker
 *     (The official vinthony/SadTalker Space was in an error state.)
 *  3) fffiloni/EchoMimic — audio-driven portrait animation, now running
 *     Gradio 6: the old /gradio_api/queue/* API is gone (404), so it uses
 *     the call protocol — POST /gradio_api/call/v2/generate_video ->
 *     event_id, then GET /gradio_api/call/generate_video/<event_id> as
 *     an SSE stream until the 'complete' event carries the output video.
 *     Inputs: [image, audio, width, height, length_frames, seed,
 *     facemask_dilation, facecrop_dilation, context_frames,
 *     context_overlap, cfg, steps, sample_rate, fps, device].
 *     https://huggingface.co/spaces/fffiloni/EchoMimic
 *
 * The owner's HF_TOKEN is sent as a bearer token (queue priority where a
 * Space honours it). Any failure returns null so the caller silently
 * falls through to Replicate SadTalker / Wav2Lip / the overlay engine.
 * Public Spaces share free GPUs/CPUs, so each Space gets its own
 * generous budget (default 8 minutes, DVA_HF_ANIMATOR_TIMEOUT_MS) —
 * production renders animate scenes sequentially and per-scene patience
 * is required.
 */
function hfAuthHeaders(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

async function hfUploadFile(
  base: string,
  apiPrefix: string,
  token: string,
  buffer: Buffer,
  filename: string,
  mime: string,
  timeoutMs: number,
): Promise<string | null> {
  const form = new FormData();
  form.append(
    'files',
    new Blob([new Uint8Array(buffer)], { type: mime }),
    filename,
  );
  const res = await fetch(`${base}${apiPrefix}/upload`, {
    method: 'POST',
    headers: hfAuthHeaders(token),
    body: form,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    logProviderError(
      `hf space upload (${base})`,
      new Error(`HTTP ${res.status}`),
    );
    return null;
  }
  const paths = (await res.json()) as string[];
  return Array.isArray(paths) && typeof paths[0] === 'string' ? paths[0] : null;
}

/**
 * Reads a Gradio SSE queue/call stream until completion / failure /
 * deadline. `label` (e.g. 'sadtalker') enables a progress line every
 * ~30s of queue wait so long free-Space queues stay visible in the log.
 *
 * Two wire dialects are understood:
 *  - Gradio 5/6: `event: complete` / `event: error` lines ahead of
 *    `data:` JSON (the completion data line may be the bare output
 *    array itself).
 *  - Gradio 4 (e.g. Wav2Lip-ZeroGPU on 4.29): DATA-ONLY JSON lines —
 *    no `event:` field, and a line may even lack the `data:` prefix;
 *    the JSON carries a `msg` discriminator: 'estimation' /
 *    'process_starts' / 'process_generating' / 'heartbeat' are
 *    keep-waiting, 'process_completed' carries {output:{data}}, and
 *    'process_error' / 'queue_full' are terminal errors.
 * A stream that ends with neither completion nor an explicit error is
 * NEVER silent: it logs 'stream ended without completion', so a missed
 * dialect can no longer masquerade as a quiet null. Callers that can
 * recover by re-reading the stream (Gradio 4 queue/data) pass
 * opts.onTerminalError to tell an explicit error apart from a silent
 * ending.
 */
async function hfReadQueueStream(
  res: Response,
  deadline: number,
  label?: string,
  opts?: { onTerminalError?: () => void },
): Promise<Array<unknown> | null> {
  if (!res.ok || !res.body) return null;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let lastEvent = '';
  const startedAt = Date.now();
  let lastProgressLog = startedAt;
  try {
    while (Date.now() < deadline) {
      const { done, value } = await reader.read();
      if (done) break;
      if (label && Date.now() - lastProgressLog >= 30_000) {
        lastProgressLog = Date.now();
        console.log(
          `[animator] ${label} still waiting… ${Math.round((Date.now() - startedAt) / 1000)}s`,
        );
      }
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed.startsWith('event:')) {
          lastEvent = trimmed.slice('event:'.length).trim();
          continue;
        }
        // Gradio 5/6 prefix their JSON with `data:`; Gradio 4
        // queue/data sends DATA-ONLY JSON lines (a bare `{...}` line,
        // no prefix at all). Accept both shapes.
        let jsonText: string | null = null;
        if (trimmed.startsWith('data:')) {
          jsonText = trimmed.slice('data:'.length).trim();
        } else if (trimmed.startsWith('{')) {
          jsonText = trimmed;
        }
        if (jsonText === null) continue;
        let payload: {
          msg?: string;
          output?: { data?: Array<unknown> };
          data?: Array<unknown>;
        };
        let parsed: unknown;
        try {
          parsed = JSON.parse(jsonText);
        } catch {
          continue;
        }
        // Gradio 6 call protocol: the 'complete' event's data line IS the
        // output array itself ([FileData, ...]), not an object wrapper.
        if (Array.isArray(parsed)) {
          if (lastEvent === 'complete') return parsed;
          continue;
        }
        payload = parsed as typeof payload;
        // Gradio 4 dialect: terminal failures arrive as data-only JSON
        // with msg 'process_error' / 'queue_full' (no `event:` line).
        if (payload.msg === 'process_error' || payload.msg === 'queue_full') {
          opts?.onTerminalError?.();
          logProviderError(
            `hf ${label || 'space'} queue stream`,
            new Error(
              `terminal msg ${payload.msg}: ${JSON.stringify(payload).slice(0, 300)}`,
            ),
          );
          return null;
        }
        if (payload.msg === 'process_failed' || lastEvent === 'error') {
          opts?.onTerminalError?.();
          console.error(
            `[provider-error] hf space queue: process failed (${payload.msg || lastEvent})`,
          );
          return null;
        }
        // Gradio 4 keep-waiting messages ('estimation',
        // 'process_starts', 'process_generating', 'heartbeat') fall
        // through with nothing to do — the read loop and its ~30s
        // progress cadence carry on exactly as before; the completion
        // message itself is handled next.
        // Legacy Gradio 3 / Gradio 4: { msg: 'process_completed', output: { data } }
        if (payload.msg === 'process_completed' && payload.output?.data) {
          return payload.output.data;
        }
        // Modern Gradio API: SSE event 'complete' carrying { data }
        if (lastEvent === 'complete' && Array.isArray(payload.data)) {
          return payload.data;
        }
      }
    }
  } catch (err) {
    logProviderError('hf space queue stream', err);
    return null;
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Ignore stream cleanup errors
    }
  }
  // The stream ended (server close or deadline) with neither a
  // completion nor an explicit error — never stay silent about it.
  logProviderError(
    `hf ${label || 'space'} queue stream`,
    new Error('stream ended without completion'),
  );
  return null;
}

/**
 * PRIMARY free animator (v1.2.6): pragnakalp/Wav2lip-ZeroGPU —
 * Wav2Lip lip-sync on Gradio 4.29.0. Protocol PROVEN live end-to-end
 * from the production host on 2026-12-03 with a real job: upload ->
 * queue/join -> queue/data SSE -> the completed FileData's .url
 * downloaded as HTTP 200 with a real h264 720x1280 video (460,269
 * bytes, 12.2s for a 12s clip; server-side job time ~47s).
 *  - Upload: POST {base}/upload (NO /gradio_api prefix on Gradio 4),
 *    one file per call, multipart field "files" (shared hfUploadFile
 *    with an empty apiPrefix).
 *  - Join: POST {base}/queue/join {"data":[imgRef, audioRef],
 *    "fn_index":0, "session_hash":<client-generated>} -> {event_id}.
 *    Gradio 4.29 REQUIRES the client to send its own session_hash —
 *    without one the join 400s with "Session hash not found." (proven
 *    live on v1.2.6). Endpoint fn_index 0 is named "run_infrence" and
 *    takes exactly [image, audio].
 *  - Stream: GET {base}/queue/data?session_hash=<the same generated
 *    hash> (SSE, read by the shared hfReadQueueStream) until
 *    process_completed. Gradio 4 speaks a DATA-ONLY msg dialect (no
 *    `event:` lines) — handled by the reader since v1.2.8, which also
 *    re-reads the stream after a silent ending (Gradio 4 replays the
 *    session state on reconnect).
 *  - Result: data[0] is the video FileData -> download via its .url
 *    first (proven), then {base}/gradio_api/file=<path>, then
 *    {base}/file/<path>.
 */
async function hfWav2LipAnimate(params: {
  token: string;
  imageBuffer: Buffer;
  audioBuffer: Buffer;
  deadline: number;
  /**
   * v1.2.17: the "face" input may be a VIDEO (the acting clip) instead
   * of a still photo — uploaded as narrator.mp4 so a Wav2Lip inference
   * that accepts video faces can lip-sync the whole performance. The
   * default (photo) behaviour is byte-for-byte the proven v1.2.6 path.
   */
  faceIsVideo?: boolean;
}): Promise<Buffer | null> {
  const base = 'https://pragnakalp-wav2lip-zerogpu.hf.space';
  const remain = () => Math.max(1000, params.deadline - Date.now());
  const startedAt = Date.now();
  const faceName = params.faceIsVideo ? 'narrator.mp4' : 'narrator.png';
  const faceMime = params.faceIsVideo ? 'video/mp4' : 'image/png';

  const imgPath = await hfUploadFile(
    base,
    '',
    params.token,
    params.imageBuffer,
    faceName,
    faceMime,
    Math.min(20000, remain()),
  );
  if (!imgPath) return null;
  const audioPath = await hfUploadFile(
    base,
    '',
    params.token,
    params.audioBuffer,
    'speech.wav',
    'audio/wav',
    Math.min(20000, remain()),
  );
  if (!audioPath) return null;

  const fileData = (p: string, orig: string, mime: string) => ({
    path: p,
    orig_name: orig,
    mime_type: mime,
    meta: { _type: 'gradio.FileData' },
  });
  // Gradio 4.29's /queue/join requires the CLIENT to supply the
  // session_hash (without it: 400 "Session hash not found."); the same
  // hash then keys the /queue/data stream. Generate 12 base36 chars.
  const sessionHash = Array.from({ length: 12 }, () =>
    Math.floor(Math.random() * 36).toString(36),
  ).join('');
  const joinRes = await fetch(`${base}/queue/join`, {
    method: 'POST',
    headers: {
      ...hfAuthHeaders(params.token),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      data: [
        fileData(imgPath, faceName, faceMime),
        fileData(audioPath, 'speech.wav', 'audio/wav'),
      ],
      fn_index: 0,
      session_hash: sessionHash,
    }),
    signal: AbortSignal.timeout(Math.min(20000, remain())),
  });
  if (!joinRes.ok) {
    const errBody = await joinRes.text().catch(() => '');
    logProviderError(
      'hf wav2lip queue/join',
      new Error(`HTTP ${joinRes.status} body: ${errBody.slice(0, 300)}`),
    );
    return null;
  }
  const joinJson = (await joinRes.json()) as { event_id?: string };
  console.log(
    `[animator] wav2lip join via /queue/join${
      joinJson.event_id ? ` event_id=${joinJson.event_id}` : ''
    }`,
  );

  // Read the queue/data SSE stream (Gradio 4 msg dialect — see
  // hfReadQueueStream). If the stream ends WITHOUT an explicit error
  // and budget remains, Gradio 4 serves the session's current state
  // (including a finished result) again on reconnect, so wait ~3s and
  // re-GET the same URL instead of giving up (v1.2.8 — on v1.2.7 the
  // reader missed the Gradio 4 dialect and a completed job was never
  // recognized). An explicit error event stops immediately.
  const streamUrl = `${base}/queue/data?session_hash=${encodeURIComponent(sessionHash)}`;
  let data: Array<unknown> | null = null;
  let terminalError = false;
  let reconnects = 0;
  while (!data && !terminalError) {
    const streamRes = await fetch(streamUrl, {
      headers: hfAuthHeaders(params.token),
      signal: AbortSignal.timeout(remain()),
    });
    if (!streamRes.ok) {
      const errBody = await streamRes.text().catch(() => '');
      logProviderError(
        'hf wav2lip queue/data stream',
        new Error(`HTTP ${streamRes.status} body: ${errBody.slice(0, 300)}`),
      );
      return null;
    }
    data = await hfReadQueueStream(streamRes, params.deadline, 'wav2lip', {
      onTerminalError: () => {
        terminalError = true;
      },
    });
    if (data || terminalError) break;
    if (params.deadline - Date.now() <= 5000) break;
    reconnects += 1;
    console.log(`[animator] wav2lip stream reconnect ${reconnects}`);
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  const raw = data?.[0] as
    | {
        video?: { path?: string; url?: string };
        path?: string;
        url?: string;
      }
    | undefined;
  // The completed payload WRAPS the file: data[0] is an object
  // {video: FileData, ...} — the FileData lives at data[0].video, NOT
  // directly at data[0] (raw SSE dump captured live 2026-12-03:
  // {"msg":"process_completed","output":{"data":[{"video":{...}}]}}).
  // Unwrap .video first (the akin23 handler already does this); reading
  // .url/.path off data[0] itself finds nothing and silently failed.
  const out = raw?.video ?? raw;
  if (!out?.url && !out?.path) {
    logProviderError(
      'hf wav2lip result',
      new Error(
        `no url/path in completed payload: ${(JSON.stringify(raw) ?? 'undefined').slice(0, 300)}`,
      ),
    );
    return null;
  }
  // Download routes, tried in order: the payload .url is PROVEN live
  // (200, real video bytes); the two file routes are fallbacks.
  const cleanPath = out.path?.replace(/^\//, '');
  const candidates: { route: string; url: string }[] = [];
  if (out.url) candidates.push({ route: 'payload-url', url: out.url });
  if (cleanPath)
    candidates.push({
      route: '/gradio_api/file=<path>',
      url: `${base}/gradio_api/file=${cleanPath}`,
    });
  if (cleanPath)
    candidates.push({
      route: '/file/<path>',
      url: `${base}/file/${cleanPath}`,
    });
  if (!candidates.length) return null;
  for (const cand of candidates) {
    const videoRes = await fetch(cand.url, {
      headers: hfAuthHeaders(params.token),
      signal: AbortSignal.timeout(Math.min(60000, remain())),
    });
    if (!videoRes.ok) {
      const errBody = await videoRes.text().catch(() => '');
      logProviderError(
        `hf wav2lip result download (${cand.route})`,
        new Error(`HTTP ${videoRes.status} body: ${errBody.slice(0, 300)}`),
      );
      continue;
    }
    const buf = Buffer.from(await videoRes.arrayBuffer());
    if (buf.length <= 10000) {
      logProviderError(
        `hf wav2lip result download (${cand.route})`,
        new Error(`suspiciously small result: ${buf.length} bytes`),
      );
      continue;
    }
    console.log(`[animator] wav2lip download via ${cand.route}`);
    console.log(
      `[animator] wav2lip ok in ${Math.round((Date.now() - startedAt) / 1000)}s`,
    );
    return buf;
  }
  return null;
}

/**
 * Free animator (v1.2.3, call protocol since v1.2.4):
 * akin23/SadTalker-API — a maintained, purpose-built SadTalker API
 * Space on Gradio 5.25.2. Its named endpoint /predict takes exactly
 * two FileData params in order (source_image, driven_audio) and
 * returns one VideoData object {video: FileData, subtitles:
 * FileData|null}. Protocol: multipart upload to /gradio_api/upload,
 * join via POST /gradio_api/call/predict (the legacy /queue/* routes
 * are GONE on current HF hosting — every one 404s, probed live
 * 2026-12-03; on a 404 from the plain call path, retry once against
 * /gradio_api/call/v2/predict), stream the result from
 * /gradio_api/call/predict/<event_id> (SSE, read by the shared
 * hfReadQueueStream), then download the result video trying the
 * root /file/<.video.path> route first, then .video.url verbatim,
 * then /gradio_api/file/<.video.path> (v1.2.5: the /gradio_api file
 * route is path-policy-blocked on this Space — 403 — while the root
 * file route serves the bytes, both probed live 2026-12-03).
 */
async function hfSadTalkerApiAnimate(params: {
  token: string;
  imageBuffer: Buffer;
  audioBuffer: Buffer;
  deadline: number;
}): Promise<Buffer | null> {
  const base = 'https://akin23-sadtalker-api.hf.space';
  const remain = () => Math.max(1000, params.deadline - Date.now());
  const startedAt = Date.now();

  const imgPath = await hfUploadFile(
    base,
    '/gradio_api',
    params.token,
    params.imageBuffer,
    'narrator.png',
    'image/png',
    Math.min(20000, remain()),
  );
  if (!imgPath) return null;
  const audioPath = await hfUploadFile(
    base,
    '/gradio_api',
    params.token,
    params.audioBuffer,
    'speech.wav',
    'audio/wav',
    Math.min(20000, remain()),
  );
  if (!audioPath) return null;

  const fileData = (p: string, orig: string, mime: string) => ({
    path: p,
    orig_name: orig,
    mime_type: mime,
    meta: { _type: 'gradio.FileData' },
  });
  const callBody = JSON.stringify({
    data: [
      fileData(imgPath, 'narrator.png', 'image/png'),
      fileData(audioPath, 'speech.wav', 'audio/wav'),
    ],
  });
  // Call protocol (v1.2.4): POST /gradio_api/call/predict returns
  // {event_id}; the result streams from GET
  // /gradio_api/call/predict/<event_id>. If the plain call join 404s,
  // retry once against the v2-mirrored join path with the same body.
  const joinPaths = [
    '/gradio_api/call/predict',
    '/gradio_api/call/v2/predict',
  ] as const;
  let eventId: string | null = null;
  let usedJoinPath: string | null = null;
  for (const joinPath of joinPaths) {
    const joinRes = await fetch(`${base}${joinPath}`, {
      method: 'POST',
      headers: {
        ...hfAuthHeaders(params.token),
        'Content-Type': 'application/json',
      },
      body: callBody,
      signal: AbortSignal.timeout(Math.min(20000, remain())),
    });
    if (joinRes.ok) {
      const joinJson = (await joinRes.json()) as { event_id?: string };
      if (!joinJson.event_id) {
        logProviderError(
          `hf sadtalker-api call join (${joinPath})`,
          new Error('join response carried no event_id'),
        );
        return null;
      }
      eventId = joinJson.event_id;
      usedJoinPath = joinPath;
      break;
    }
    const errBody = await joinRes.text().catch(() => '');
    logProviderError(
      `hf sadtalker-api call join (${joinPath})`,
      new Error(`HTTP ${joinRes.status} body: ${errBody.slice(0, 300)}`),
    );
    if (joinRes.status !== 404) return null;
  }
  if (!eventId || !usedJoinPath) return null;
  console.log(`[animator] sadtalker-api join via ${usedJoinPath}`);

  // Gradio serves the result stream at the UNVERSIONED call path in
  // both cases; only if a v2 join's stream 404s there, fall back to
  // the v2-mirrored stream path.
  const streamPaths =
    usedJoinPath === '/gradio_api/call/v2/predict'
      ? [
          `/gradio_api/call/predict/${encodeURIComponent(eventId)}`,
          `/gradio_api/call/v2/predict/${encodeURIComponent(eventId)}`,
        ]
      : [`/gradio_api/call/predict/${encodeURIComponent(eventId)}`];
  let streamRes: Response | null = null;
  for (const streamPath of streamPaths) {
    const res = await fetch(`${base}${streamPath}`, {
      headers: hfAuthHeaders(params.token),
      signal: AbortSignal.timeout(remain()),
    });
    if (res.ok) {
      streamRes = res;
      break;
    }
    const errBody = await res.text().catch(() => '');
    logProviderError(
      `hf sadtalker-api call stream (${streamPath})`,
      new Error(`HTTP ${res.status} body: ${errBody.slice(0, 300)}`),
    );
    if (res.status !== 404) return null;
  }
  if (!streamRes) return null;
  const data = await hfReadQueueStream(
    streamRes,
    params.deadline,
    'sadtalker-api',
  );
  // /predict returns one VideoData object: {video, subtitles}.
  const out = data?.[0] as
    | { video?: { path?: string; url?: string } }
    | undefined;
  const videoRef = out?.video;
  if (!videoRef) return null;
  // Download routes, tried in order (v1.2.5): on this Space the ROOT
  // /file/<path> route serves the result (proven live 2026-12-03:
  // 200, full video bytes), while /gradio_api/file/<path> — and the
  // payload .url, which points at it — are path-policy-blocked
  // (403 "File not allowed"). Root route first, .url and the
  // /gradio_api route kept as fallbacks.
  const cleanPath = videoRef.path?.replace(/^\//, '');
  const candidates: { route: string; url: string }[] = [];
  if (cleanPath)
    candidates.push({ route: '/file/<path>', url: `${base}/file/${cleanPath}` });
  if (videoRef.url)
    candidates.push({ route: 'payload-url', url: videoRef.url });
  if (cleanPath)
    candidates.push({
      route: '/gradio_api/file/<path>',
      url: `${base}/gradio_api/file/${cleanPath}`,
    });
  if (!candidates.length) return null;
  let buf: Buffer | null = null;
  for (const cand of candidates) {
    const videoRes = await fetch(cand.url, {
      headers: hfAuthHeaders(params.token),
      signal: AbortSignal.timeout(Math.min(30000, remain())),
    });
    if (!videoRes.ok) {
      const errBody = await videoRes.text().catch(() => '');
      logProviderError(
        `hf sadtalker-api result download (${cand.route})`,
        new Error(`HTTP ${videoRes.status} body: ${errBody.slice(0, 300)}`),
      );
      continue;
    }
    const b = Buffer.from(await videoRes.arrayBuffer());
    if (b.length <= 10000) {
      logProviderError(
        `hf sadtalker-api result download (${cand.route})`,
        new Error(`suspiciously small result: ${b.length} bytes`),
      );
      continue;
    }
    console.log(`[animator] sadtalker-api download via ${cand.route}`);
    buf = b;
    break;
  }
  if (!buf) return null;
  console.log(
    `[animator] sadtalker-api ok via ${usedJoinPath} in ${Math.round((Date.now() - startedAt) / 1000)}s`,
  );
  return buf;
}

async function hfSadTalkerAnimate(params: {
  token: string;
  imageBuffer: Buffer;
  audioBuffer: Buffer;
  deadline: number;
}): Promise<Buffer | null> {
  const base = 'https://kevinwang676-sadtalker.hf.space';
  const remain = () => Math.max(1000, params.deadline - Date.now());

  const imgPath = await hfUploadFile(
    base,
    '',
    params.token,
    params.imageBuffer,
    'narrator.png',
    'image/png',
    Math.min(20000, remain()),
  );
  if (!imgPath) return null;
  const audioPath = await hfUploadFile(
    base,
    '',
    params.token,
    params.audioBuffer,
    'speech.wav',
    'audio/wav',
    Math.min(20000, remain()),
  );
  if (!audioPath) return null;

  const fileRef = (p: string, orig: string) => ({
    name: p,
    data: p,
    is_file: true,
    orig_name: orig,
  });
  const predictBody = JSON.stringify({
    data: [
      fileRef(imgPath, 'narrator.png'),
      fileRef(audioPath, 'speech.wav'),
      'crop',
      false,
      false,
      2,
      256,
      0,
    ],
    fn_index: 0,
  });
  // Synchronous predict: the Gradio 3 queue API is GONE on current HF
  // hosting — POST /queue/join answers 404 {"detail":"Not Found"} on
  // both the root and /gradio_api prefixes (probed live 2026-12-03).
  // The synchronous predict endpoints still exist: POST /api/predict/
  // with {} answers 422 (pydantic wants the `data` field), and
  // /run/predict behaves the same. CPU inference is slow, so the call
  // gets the Space's whole remaining budget. On 404/405 from
  // /api/predict/ retry once against /run/predict with the same body.
  const predictPaths = ['/api/predict/', '/run/predict'] as const;
  let predictJson: { data?: Array<unknown> } | null = null;
  let usedPredictPath: string | null = null;
  const predictStartedAt = Date.now();
  for (const predictPath of predictPaths) {
    const predictRes = await fetch(`${base}${predictPath}`, {
      method: 'POST',
      headers: {
        ...hfAuthHeaders(params.token),
        'Content-Type': 'application/json',
      },
      body: predictBody,
      signal: AbortSignal.timeout(remain()),
    });
    if (predictRes.ok) {
      predictJson = (await predictRes.json()) as { data?: Array<unknown> };
      usedPredictPath = predictPath;
      break;
    }
    const errBody = await predictRes.text().catch(() => '');
    logProviderError(
      `hf sadtalker predict (${predictPath})`,
      new Error(`HTTP ${predictRes.status} body: ${errBody.slice(0, 300)}`),
    );
    if (predictRes.status !== 404 && predictRes.status !== 405) return null;
  }
  if (!predictJson || !usedPredictPath) return null;

  const out = predictJson.data?.[0] as
    | string
    | { name?: string; path?: string; url?: string }
    | undefined;
  if (!out) return null;
  const outPath = typeof out === 'string' ? out : out.name || out.path;
  const outUrl =
    typeof out === 'object' && out.url
      ? out.url
      : outPath
        ? `${base}/file/${outPath.replace(/^\//, '')}`
        : null;
  if (!outUrl) return null;
  const videoRes = await fetch(outUrl, {
    headers: hfAuthHeaders(params.token),
    signal: AbortSignal.timeout(Math.min(30000, remain())),
  });
  if (!videoRes.ok) {
    const errBody = await videoRes.text().catch(() => '');
    logProviderError(
      'hf sadtalker result download',
      new Error(`HTTP ${videoRes.status} body: ${errBody.slice(0, 300)}`),
    );
    return null;
  }
  const buf = Buffer.from(await videoRes.arrayBuffer());
  if (buf.length <= 10000) return null;
  console.log(
    `[animator] sadtalker predict via ${usedPredictPath} ok in ${Math.round((Date.now() - predictStartedAt) / 1000)}s`,
  );
  return buf;
}

async function hfEchoMimicAnimate(params: {
  token: string;
  imageBuffer: Buffer;
  audioBuffer: Buffer;
  targetDur: number;
  deadline: number;
}): Promise<Buffer | null> {
  const base = 'https://fffiloni-echomimic.hf.space';
  const remain = () => Math.max(1000, params.deadline - Date.now());

  const imgPath = await hfUploadFile(
    base,
    '/gradio_api',
    params.token,
    params.imageBuffer,
    'narrator.png',
    'image/png',
    Math.min(20000, remain()),
  );
  if (!imgPath) return null;
  const audioPath = await hfUploadFile(
    base,
    '/gradio_api',
    params.token,
    params.audioBuffer,
    'speech.wav',
    'audio/wav',
    Math.min(20000, remain()),
  );
  if (!audioPath) return null;

  const fileData = (p: string, orig: string, mime: string) => ({
    path: p,
    orig_name: orig,
    mime_type: mime,
    meta: { _type: 'gradio.FileData' },
  });
  // EchoMimic 'Length' is a frame count at its FPS (24).
  const lengthFrames = Math.max(
    48,
    Math.min(600, Math.round(params.targetDur * 24)),
  );
  // Gradio 6 call protocol (the /gradio_api/queue/* API was removed and
  // answers 404): POST /gradio_api/call/v2/<endpoint> returns an event
  // id; GET /gradio_api/call/<endpoint>/<event_id> streams SSE until the
  // 'complete' event carries the output array.
  const callRes = await fetch(`${base}/gradio_api/call/v2/generate_video`, {
    method: 'POST',
    headers: {
      ...hfAuthHeaders(params.token),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      data: [
        fileData(imgPath, 'narrator.png', 'image/png'),
        fileData(audioPath, 'speech.wav', 'audio/wav'),
        512,
        512,
        lengthFrames,
        420,
        0.1,
        0.5,
        12,
        3,
        2.5,
        30,
        16000,
        24,
        'cuda',
      ],
    }),
    signal: AbortSignal.timeout(Math.min(15000, remain())),
  });
  if (!callRes.ok) {
    const errBody = await callRes.text().catch(() => '');
    logProviderError(
      'hf echomimic call/v2/generate_video',
      new Error(`HTTP ${callRes.status} body: ${errBody.slice(0, 300)}`),
    );
    return null;
  }
  const callJson = (await callRes.json()) as { event_id?: string };
  if (!callJson.event_id) return null;
  console.log('[animator] echomimic call via /gradio_api/call/v2/generate_video');

  const streamRes = await fetch(
    `${base}/gradio_api/call/generate_video/${callJson.event_id}`,
    {
      headers: hfAuthHeaders(params.token),
      signal: AbortSignal.timeout(remain()),
    },
  );
  const data = await hfReadQueueStream(streamRes, params.deadline, 'echomimic');
  const out = data?.[0] as { path?: string; url?: string } | undefined;
  if (!out) return null;
  // Same download-route order as the SadTalker-API path (v1.2.5):
  // root /file/<path> first, then the payload .url verbatim, then
  // /gradio_api/file/<path>.
  const cleanPath = out.path?.replace(/^\//, '');
  const candidates: { route: string; url: string }[] = [];
  if (cleanPath)
    candidates.push({ route: '/file/<path>', url: `${base}/file/${cleanPath}` });
  if (out.url) candidates.push({ route: 'payload-url', url: out.url });
  if (cleanPath)
    candidates.push({
      route: '/gradio_api/file/<path>',
      url: `${base}/gradio_api/file/${cleanPath}`,
    });
  for (const cand of candidates) {
    const videoRes = await fetch(cand.url, {
      headers: hfAuthHeaders(params.token),
      signal: AbortSignal.timeout(Math.min(30000, remain())),
    });
    if (!videoRes.ok) {
      const errBody = await videoRes.text().catch(() => '');
      logProviderError(
        `hf echomimic result download (${cand.route})`,
        new Error(`HTTP ${videoRes.status} body: ${errBody.slice(0, 300)}`),
      );
      continue;
    }
    const buf = Buffer.from(await videoRes.arrayBuffer());
    if (buf.length > 10000) {
      console.log(`[animator] echomimic download via ${cand.route}`);
      return buf;
    }
  }
  return null;
}

/**
 * Per-Space time budget for the free HF animator: CPU SadTalker and
 * ZeroGPU EchoMimic queues + renders routinely take minutes, so each
 * Space gets its own generous budget (default 8 minutes, overridable
 * via DVA_HF_ANIMATOR_TIMEOUT_MS). Uploads count inside the budget.
 */
function hfAnimatorTimeoutMs(): number {
  const raw = Number(process.env.DVA_HF_ANIMATOR_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 8 * 60_000;
}

/**
 * Tries the free HF Spaces in order, each under its own deadline.
 * Returns the downloaded talking-head video plus a provider tag.
 * Scenes animate sequentially — no parallel Space calls.
 */
export async function animateNarratorWithFreeHfSpaces(params: {
  token: string;
  imageBuffer: Buffer;
  audioBuffer: Buffer;
  targetDur: number;
}): Promise<{ videoBuffer: Buffer; tag: string } | null> {
  const perSpaceMs = hfAnimatorTimeoutMs();
  // Every downloaded candidate is ffprobe-verified (real video stream,
  // duration >= 1s) before acceptance — see acceptAnimatorBuffer.
  try {
    const lip = await hfWav2LipAnimate({
      token: params.token,
      imageBuffer: params.imageBuffer,
      audioBuffer: params.audioBuffer,
      deadline: Date.now() + perSpaceMs,
    });
    if (lip) {
      const verified = await acceptAnimatorBuffer(lip, 'wav2lip');
      if (verified) return { videoBuffer: verified, tag: 'hf-wav2lip-free' };
    }
  } catch (err) {
    // Try the next free Space — failure logged for diagnosis.
    logProviderError('hf wav2lip space', err);
  }
  try {
    const api = await hfSadTalkerApiAnimate({
      token: params.token,
      imageBuffer: params.imageBuffer,
      audioBuffer: params.audioBuffer,
      deadline: Date.now() + perSpaceMs,
    });
    if (api) {
      const verified = await acceptAnimatorBuffer(api, 'sadtalker-api');
      if (verified) return { videoBuffer: verified, tag: 'hf-sadtalker-api-free' };
    }
  } catch (err) {
    // Try the next free Space — failure logged for diagnosis.
    logProviderError('hf sadtalker-api space', err);
  }
  try {
    const sad = await hfSadTalkerAnimate({
      token: params.token,
      imageBuffer: params.imageBuffer,
      audioBuffer: params.audioBuffer,
      deadline: Date.now() + perSpaceMs,
    });
    if (sad) {
      const verified = await acceptAnimatorBuffer(sad, 'sadtalker');
      if (verified) return { videoBuffer: verified, tag: 'hf-sadtalker-free' };
    }
  } catch (err) {
    // Try the next free Space — failure logged for diagnosis.
    logProviderError('hf sadtalker space', err);
  }
  try {
    const echo = await hfEchoMimicAnimate({
      token: params.token,
      imageBuffer: params.imageBuffer,
      audioBuffer: params.audioBuffer,
      targetDur: params.targetDur,
      deadline: Date.now() + perSpaceMs,
    });
    if (echo) {
      const verified = await acceptAnimatorBuffer(echo, 'echomimic');
      if (verified) return { videoBuffer: verified, tag: 'hf-echomimic-free' };
    }
  } catch (err) {
    // Fall through to the paid/overlay chain — failure logged.
    logProviderError('hf echomimic space', err);
  }
  return null;
}

/**
 * «التمثيل الكامل» attempt for ONE narrator scene (v1.2.17):
 * photo -> image-to-video acting clip (silent, gestures/expressions)
 * -> ping-pong extension to the speech length -> the existing
 * Wav2Lip pass over the acting clip with the scene's FINAL speech
 * audio (whatever its source — TTS chunk, per-scene TTS, or the
 * owner's own recording) -> normalize + Face ID Lock verification.
 *
 * NEVER throws: any failure returns { ok: false, reason } with a
 * short Arabic reason, and the caller falls back to the classic
 * lip-sync chain for THIS scene only and records the fallback
 * visibly (provider tag + owner notification). Production must not
 * die because an acting Space is down.
 */
async function tryActingNarratorClip(params: {
  sceneIndex: number;
  projectDir: string;
  narratorBuffer: Buffer;
  speechWavPath: string;
  targetDur: number;
  genre: string;
  tone: GeneratedScene['tone'];
  visualPrompt?: string;
  aspectRatio: '9:16' | '16:9' | '1:1';
  dims: { w: number; h: number };
  sceneMp4Path: string;
}): Promise<{ ok: true } | { ok: false; reason: string }> {
  const tag = `acting_${params.sceneIndex}`;
  const rawPath = path.join(params.projectDir, `${tag}_raw.mp4`);
  const extendedPath = path.join(params.projectDir, `${tag}_extended.mp4`);
  const lipPath = path.join(params.projectDir, `${tag}_lip.mp4`);
  const candPath = path.join(params.projectDir, `${tag}_cand.mp4`);
  const framePath = path.join(params.projectDir, `${tag}_frame.jpg`);
  const cleanup = () => {
    for (const p of [rawPath, extendedPath, lipPath, candPath, framePath]) {
      try {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      } catch {
        // Ignore cleanup error
      }
    }
  };
  try {
    if (!actingEngineConfigured()) {
      return {
        ok: false,
        reason:
          'خدمة التمثيل الكامل غير مُعدّة (رابط ACTING_API_URL فارغ في لوحة المالك)',
      };
    }
    const hfToken = process.env.HF_TOKEN?.trim() || '';
    const generated = await generateActingClip({
      imageBuffer: params.narratorBuffer,
      prompt: buildActingPrompt({
        genre: params.genre,
        tone: params.tone,
        visualPrompt: params.visualPrompt,
        aspectRatio: params.aspectRatio,
      }),
      negativePrompt: buildActingNegativePrompt(),
      targetSec: Math.min(params.targetDur, 10),
      token: hfToken,
      deadline: Date.now() + actingTimeoutMs(),
    });
    fs.writeFileSync(rawPath, generated.videoBuffer);
    const verifiedRaw = await acceptAnimatorBuffer(
      generated.videoBuffer,
      'acting i2v',
    );
    if (!verifiedRaw) {
      return {
        ok: false,
        reason: 'نتيجة خدمة التمثيل ليست فيديو حقيقياً (رفضها فحص ffprobe)',
      };
    }
    console.log(
      `[animator] acting clip ok via ${generated.dialect}/${generated.endpoint} — extending to ${params.targetDur.toFixed(1)}s`,
    );

    await extendClipPingPong({
      srcPath: rawPath,
      targetSec: params.targetDur,
      outPath: extendedPath,
      width: params.dims.w,
      height: params.dims.h,
    });

    // Lip-sync pass over the ACTING clip (not the photo): the mouth
    // must match the scene's real narration audio.
    const lip = await hfWav2LipAnimate({
      token: hfToken,
      imageBuffer: fs.readFileSync(extendedPath),
      audioBuffer: fs.readFileSync(params.speechWavPath),
      deadline: Date.now() + hfAnimatorTimeoutMs(),
      faceIsVideo: true,
    });
    if (!lip) {
      return {
        ok: false,
        reason: 'مزامنة الشفايف على مقطع التمثيل فشلت (خدمة Wav2Lip لم تُرجع نتيجة)',
      };
    }
    const verifiedLip = await acceptAnimatorBuffer(lip, 'acting wav2lip');
    if (!verifiedLip) {
      return {
        ok: false,
        reason: 'نتيجة مزامنة الشفايف على مقطع التمثيل ليست فيديو حقيقياً',
      };
    }
    fs.writeFileSync(lipPath, verifiedLip);

    // Normalize dimensions/fps and mux the REAL speech audio — the
    // same recipe the classic HF chain uses.
    await execFileAsync('ffmpeg', [
      '-y',
      '-i',
      lipPath,
      '-i',
      params.speechWavPath,
      '-vf',
      `scale=${params.dims.w}:${params.dims.h}:force_original_aspect_ratio=increase,crop=${params.dims.w}:${params.dims.h},fps=25,format=yuv420p`,
      '-map',
      '0:v',
      '-map',
      '1:a',
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '23',
      '-c:a',
      'aac',
      '-b:a',
      '128k',
      '-shortest',
      candPath,
    ]);

    // Face ID Lock: the generated performance must still be the
    // owner's photo subject — a drifted face is rejected, never shipped.
    await execFileAsync('ffmpeg', [
      '-y',
      '-ss',
      '1',
      '-i',
      candPath,
      '-vframes',
      '1',
      framePath,
    ]);
    if (!fs.existsSync(framePath)) {
      return { ok: false, reason: 'تعذر استخراج إطار للتحقق من وجه الراوي' };
    }
    const check = await verifyFaceIdentityConsistency(
      params.narratorBuffer,
      fs.readFileSync(framePath),
    );
    if (!check.matched) {
      return {
        ok: false,
        reason: 'قفل الوجه رفض نتيجة التمثيل (ملامح الوجه تغيّرت عن صورة الراوي)',
      };
    }
    fs.renameSync(candPath, params.sceneMp4Path);
    return { ok: true };
  } catch (err) {
    const info = logProviderError('acting narrator engine', err);
    return {
      ok: false,
      reason: `تعذر التمثيل الكامل: ${upstreamReasonShort(info)}`,
    };
  } finally {
    cleanup();
  }
}

// ---------------------------------------------------------------------------
// Chunked TTS (v1.2.15) — one consistent narrator voice across the video.
//
// Owner verdict on v1.2.14's first video: the narrator voice CHANGED
// between scenes, because narration was synthesized in one small Gemini
// TTS call per scene and each independent call drifts in timbre and
// prosody. From v1.2.15 the pending scenes of a full render are grouped
// into larger chunks (consecutive scenes, same voice + tone, up to
// CHUNK_TTS_MAX_SCENES scenes or CHUNK_TTS_MAX_CHARS characters,
// whichever comes first; a scene is never split). Each chunk is
// synthesized in ONE TTS call — same voice id and the same fixed style
// instruction the per-scene call already builds — with a clear pause
// marker between scene texts, then split back into the usual
// speech_N.wav files by detecting the inserted silences.
//
// Chunking is strictly an optimization layer: if synthesis, silence
// detection, or segment-count validation fails for a chunk, those
// scenes silently fall back to the existing per-scene TTS inside
// renderSingleSceneClip. Chunking alone never fails a render.
// ---------------------------------------------------------------------------
export const CHUNK_TTS_MAX_SCENES = 4;
export const CHUNK_TTS_MAX_CHARS = 650;
const CHUNK_TTS_SEPARATOR = '\n...\n';
const CHUNK_SILENCE_NOISE = '-45dB';
const CHUNK_SILENCE_MIN_SEC = 0.6;

export interface SilenceInterval {
  startSec: number;
  endSec: number;
  durationSec: number;
}

/** Detect silence intervals in a WAV via ffmpeg's silencedetect filter. */
export async function detectSilenceIntervals(
  wavPath: string,
): Promise<SilenceInterval[]> {
  const { stderr } = await execFileAsync('ffmpeg', [
    '-i',
    wavPath,
    '-af',
    `silencedetect=noise=${CHUNK_SILENCE_NOISE}:d=${CHUNK_SILENCE_MIN_SEC}`,
    '-f',
    'null',
    '-',
  ]);
  const intervals: SilenceInterval[] = [];
  let pendingStart: number | null = null;
  for (const line of String(stderr).split('\n')) {
    const startMatch = /silence_start:\s*([\d.]+)/.exec(line);
    if (startMatch) {
      pendingStart = Number(startMatch[1]);
      continue;
    }
    const endMatch =
      /silence_end:\s*([\d.]+)\s*\|\s*silence_duration:\s*([\d.]+)/.exec(line);
    if (endMatch && pendingStart !== null) {
      intervals.push({
        startSec: pendingStart,
        endSec: Number(endMatch[1]),
        durationSec: Number(endMatch[2]),
      });
      pendingStart = null;
    }
  }
  if (pendingStart !== null) {
    // A silence that runs to end-of-file has no silence_end line.
    const total = await probeMediaDurationSec(wavPath);
    if (total > pendingStart) {
      intervals.push({
        startSec: pendingStart,
        endSec: total,
        durationSec: total - pendingStart,
      });
    }
  }
  return intervals.sort((a, b) => a.startSec - b.startSec);
}

/**
 * Turn detected silences into per-scene segments. The chunk must contain
 * EXACTLY (sceneCount - 1) internal silences — the inserted separators,
 * in order. Any other count means the TTS did not pause where expected
 * (or paused inside a scene), so the split is rejected (null) and the
 * caller falls back to per-scene TTS for the whole chunk.
 */
export function chunkSpeechSegments(
  totalDurationSec: number,
  silences: SilenceInterval[],
  sceneCount: number,
): Array<{ startSec: number; endSec: number }> | null {
  if (sceneCount < 1 || totalDurationSec <= 0) return null;
  if (sceneCount === 1) return [{ startSec: 0, endSec: totalDurationSec }];
  const internal = silences.filter(
    (s) => s.startSec > 0.1 && s.endSec < totalDurationSec - 0.1,
  );
  if (internal.length !== sceneCount - 1) return null;
  const segments: Array<{ startSec: number; endSec: number }> = [];
  let cursor = 0;
  for (const s of internal) {
    segments.push({ startSec: cursor, endSec: s.startSec });
    cursor = s.endSec;
  }
  segments.push({ startSec: cursor, endSec: totalDurationSec });
  if (segments.some((seg) => seg.endSec - seg.startSec < 0.2)) return null;
  return segments;
}

/**
 * Split a chunk WAV into speech_<sceneIndex>.wav files (24 kHz mono,
 * the same format per-scene synthesis produces). Returns false on any
 * mismatch/failure so the caller falls back to per-scene TTS.
 */
export async function splitChunkAudioBySilence(params: {
  chunkWavPath: string;
  projectDir: string;
  sceneIndices: number[];
}): Promise<boolean> {
  try {
    const total = await probeMediaDurationSec(params.chunkWavPath);
    if (!Number.isFinite(total) || total <= 0) return false;
    const silences = await detectSilenceIntervals(params.chunkWavPath);
    const segments = chunkSpeechSegments(
      total,
      silences,
      params.sceneIndices.length,
    );
    if (!segments) return false;
    for (let k = 0; k < segments.length; k++) {
      const seg = segments[k];
      const outPath = path.join(
        params.projectDir,
        `speech_${params.sceneIndices[k]}.wav`,
      );
      const tmpPath = `${outPath}.chunk.tmp.wav`;
      await execFileAsync('ffmpeg', [
        '-y',
        '-i',
        params.chunkWavPath,
        '-ss',
        seg.startSec.toFixed(3),
        '-to',
        seg.endSec.toFixed(3),
        '-ac',
        '1',
        '-ar',
        '24000',
        tmpPath,
      ]);
      const dur = await probeMediaDurationSec(tmpPath);
      const expected = seg.endSec - seg.startSec;
      if (
        !Number.isFinite(dur) ||
        dur <= 0.15 ||
        Math.abs(dur - expected) > 0.35
      ) {
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          // Ignore cleanup error
        }
        return false;
      }
      fs.renameSync(tmpPath, outPath);
    }
    return true;
  } catch (err) {
    logProviderError('chunked tts silence split', err);
    return false;
  }
}

/**
 * Convert any audio file to the pipeline speech format (24 kHz mono
 * WAV) at `outputWavPath`. Used for the owner's own recordings.
 */
export async function convertAudioToSpeechWav(
  inputPath: string,
  outputWavPath: string,
): Promise<void> {
  await execFileAsync('ffmpeg', [
    '-y',
    '-i',
    inputPath,
    '-ac',
    '1',
    '-ar',
    '24000',
    outputWavPath,
  ]);
}

export interface NarrationSegment {
  sceneIndex: number;
  path: string;
  startSec: number;
  endSec: number;
  durationSec: number;
}

/**
 * v1.2.16 (B2 «تسجيلي أنا»): split the owner's ONE full narration
 * recording across the project's scenes, in order, using the same
 * silence machinery as chunked TTS. The owner reads the whole story
 * aloud with a clear pause between scenes; detected pauses become the
 * scene boundaries:
 *  - pauses == scenes-1  → exact split (chunkSpeechSegments rules).
 *  - pauses  > scenes-1  → the LONGEST pauses win (inter-scene pauses
 *    are longer than mid-sentence ones); the rest merge into segments.
 *  - pauses  < scenes-1  → the first (pauses+1) scenes get segments;
 *    the remaining scenes keep normal TTS. The caller reports the
 *    detected-vs-expected counts honestly — nothing is faked.
 * Segment WAVs are written under NARRATIONS_DIR/<projectId>/ and any
 * previous split for the project is replaced.
 */
export async function splitNarrationIntoSceneSegments(params: {
  narrationWavPath: string;
  projectId: string;
  sceneCount: number;
}): Promise<{ segmentsDetected: number; segments: NarrationSegment[] }> {
  const total = await probeMediaDurationSec(params.narrationWavPath);
  if (!Number.isFinite(total) || total <= 0) {
    throw new Error('تعذر قراءة مدة تسجيل التعليق — تأكد أن الملف صوتي صالح.');
  }
  const silences = await detectSilenceIntervals(params.narrationWavPath);
  const internal = silences.filter(
    (s) => s.startSec > 0.1 && s.endSec < total - 0.1,
  );
  const segmentsDetected = internal.length + 1;

  let ranges: Array<{ startSec: number; endSec: number }> | null = null;
  if (params.sceneCount <= 1) {
    ranges = [{ startSec: 0, endSec: total }];
  } else if (internal.length === params.sceneCount - 1) {
    ranges = chunkSpeechSegments(total, silences, params.sceneCount);
  } else if (internal.length > params.sceneCount - 1) {
    const chosen = [...internal]
      .sort((a, b) => b.durationSec - a.durationSec)
      .slice(0, params.sceneCount - 1)
      .sort((a, b) => a.startSec - b.startSec);
    ranges = [];
    let cursor = 0;
    for (const s of chosen) {
      ranges.push({ startSec: cursor, endSec: s.startSec });
      cursor = s.endSec;
    }
    ranges.push({ startSec: cursor, endSec: total });
    if (ranges.some((r) => r.endSec - r.startSec < 0.2)) ranges = null;
  } else {
    // Fewer pauses than scenes: map the segments that exist, in order.
    ranges = [];
    let cursor = 0;
    for (const s of internal) {
      ranges.push({ startSec: cursor, endSec: s.startSec });
      cursor = s.endSec;
    }
    ranges.push({ startSec: cursor, endSec: total });
  }
  if (!ranges) {
    throw new Error(
      'تعذر تقسيم التسجيل على المشاهد — سجّل التعليق من جديد مع وقفة واضحة (ثانية أو أكثر) بين كل مشهد والتالي.',
    );
  }

  const segDir = assertPathInside(
    NARRATIONS_DIR,
    path.join(NARRATIONS_DIR, params.projectId),
  );
  fs.rmSync(segDir, { recursive: true, force: true });
  fs.mkdirSync(segDir, { recursive: true });

  const segments: NarrationSegment[] = [];
  const mapped = Math.min(ranges.length, params.sceneCount);
  for (let i = 0; i < mapped; i++) {
    const r = ranges[i];
    const outPath = path.join(segDir, `seg_${i}.wav`);
    await execFileAsync('ffmpeg', [
      '-y',
      '-i',
      params.narrationWavPath,
      '-ss',
      r.startSec.toFixed(3),
      '-to',
      r.endSec.toFixed(3),
      '-ac',
      '1',
      '-ar',
      '24000',
      outPath,
    ]);
    const dur = await probeMediaDurationSec(outPath);
    if (!Number.isFinite(dur) || dur <= 0.15) {
      throw new Error(
        `تعذر استخراج مقطع المشهد ${i + 1} من التسجيل — أعد التسجيل بوقفات أوضح بين المشاهد.`,
      );
    }
    segments.push({
      sceneIndex: i,
      path: outPath,
      startSec: Number(r.startSec.toFixed(3)),
      endSec: Number(r.endSec.toFixed(3)),
      durationSec: Number(dur.toFixed(3)),
    });
  }
  return { segmentsDetected, segments };
}

/**
 * Group pending scene indices into speech chunks: consecutive indices
 * with the same voiceId and tone, at most CHUNK_TTS_MAX_SCENES scenes
 * and CHUNK_TTS_MAX_CHARS characters per chunk (a single longer scene
 * forms its own chunk; scenes are never split).
 */
export function groupScenesIntoSpeechChunks(
  pendingIndices: number[],
  scenes: GeneratedScene[],
): number[][] {
  const chunks: number[][] = [];
  let current: number[] = [];
  let currentChars = 0;
  const flush = () => {
    if (current.length > 0) chunks.push(current);
    current = [];
    currentChars = 0;
  };
  for (const idx of pendingIndices) {
    const scene = scenes[idx];
    const text = (scene?.text || '').trim();
    if (!scene || !text) {
      // An empty-text scene is left to the per-scene path and breaks
      // the run so no chunk ever spans across it.
      flush();
      continue;
    }
    const prevIdx = current[current.length - 1];
    const prev = prevIdx !== undefined ? scenes[prevIdx] : undefined;
    const breaks =
      prev !== undefined &&
      (idx !== prevIdx + 1 ||
        scene.voiceId !== prev.voiceId ||
        scene.tone !== prev.tone ||
        current.length >= CHUNK_TTS_MAX_SCENES ||
        currentChars + text.length > CHUNK_TTS_MAX_CHARS);
    if (breaks) flush();
    current.push(idx);
    currentChars += text.length;
  }
  flush();
  return chunks;
}

/**
 * Pre-generate narration for pending scenes in chunks. Returns a map
 * sceneIndex -> TTS provider for every scene whose speech_N.wav was
 * produced by a successful chunk synthesis + silence split. Scenes not
 * in the map are rendered with the classic per-scene TTS. This function
 * never throws: chunking must never fail a render by itself.
 */
async function prepareChunkedSpeech(params: {
  pendingIndices: number[];
  scenes: GeneratedScene[];
  projectDir: string;
  ownerCodeId: string;
}): Promise<Map<number, string>> {
  const prepared = new Map<number, string>();
  const chunks = groupScenesIntoSpeechChunks(
    params.pendingIndices,
    params.scenes,
  ).filter((c) => c.length >= 2);
  for (const chunk of chunks) {
    const first = params.scenes[chunk[0]];
    const chunkWavPath = path.join(
      params.projectDir,
      `speech_chunk_${chunk[0]}_${chunk[chunk.length - 1]}.wav`,
    );
    try {
      const joinedText = chunk
        .map((i) => params.scenes[i].text.trim())
        .join(CHUNK_TTS_SEPARATOR);
      const result = await synthesizeEgyptianSpeechWav({
        text: joinedText,
        voiceId: first.voiceId,
        tone: first.tone,
        ownerCodeId: params.ownerCodeId,
        outputWavPath: chunkWavPath,
      });
      // The local cadence placeholder is not real speech — leave these
      // scenes to the per-scene path, which fails loudly exactly as
      // before when no real provider answers.
      if (result.provider === 'local-cadence-fallback') continue;
      const ok = await splitChunkAudioBySilence({
        chunkWavPath,
        projectDir: params.projectDir,
        sceneIndices: chunk,
      });
      if (ok) {
        for (const i of chunk) prepared.set(i, result.provider);
      }
    } catch (err) {
      // Fall back to per-scene TTS for this chunk — never fail here.
      logProviderError('chunked tts synthesis', err);
    } finally {
      try {
        if (fs.existsSync(chunkWavPath)) fs.unlinkSync(chunkWavPath);
      } catch {
        // Ignore cleanup error
      }
    }
  }
  return prepared;
}

export async function renderSingleSceneClip(params: {
  projectId: string;
  ownerCodeId: string;
  scene: GeneratedScene;
  sceneIndex: number;
  preparedSpeechProvider?: string;
  projectDir: string;
  narratorPortraitPath: string | null;
  narratorBuffer: Buffer | null;
  faceLock: FaceLockProfile;
  genre: string;
  aspectRatio: '9:16' | '16:9' | '1:1';
  dims: { w: number; h: number };
  overlays: Awaited<ReturnType<typeof createMouthAndBlinkOverlays>> | null;
  /** v1.2.17: per-project narrator animation mode ('lipsync' default). */
  animationMode?: NarratorAnimationMode;
  /**
   * v1.2.17: called when «التمثيل الكامل» could not be used for this
   * scene and the classic lip-sync chain took over — the job records
   * the fallback visibly (the scene's provider tag is also marked).
   */
  onActingFallback?: (sceneIndex: number, reason: string) => void;
}): Promise<{ sceneMp4Path: string; speechWavPath: string; actualDurationSec: number; provider: string }> {
  const speechWavPath = path.join(params.projectDir, `speech_${params.sceneIndex}.wav`);
  const sceneMp4Path = path.join(params.projectDir, `scene_${params.sceneIndex}.mp4`);

  // 1) Synthesize Egyptian Arabic voice with emotion + fallback.
  // v1.2.15: when the job pre-generated this scene's speech inside a
  // chunked-TTS batch (one call for several consecutive scenes, split
  // back by silence — see prepareChunkedSpeech), reuse that file so
  // the narrator voice stays identical across scenes. Otherwise
  // synthesize per-scene exactly as before.
  const ttsResult =
    params.preparedSpeechProvider && fs.existsSync(speechWavPath)
      ? {
          durationSec: await probeMediaDurationSec(speechWavPath),
          provider: params.preparedSpeechProvider,
          lastErrorReason: undefined as string | undefined,
        }
      : await synthesizeEgyptianSpeechWav({
          text: params.scene.text,
          voiceId: params.scene.voiceId,
          tone: params.scene.tone,
          ownerCodeId: params.ownerCodeId,
          outputWavPath: speechWavPath,
        });

  // LOUD FAILURE (v1.1.3): the local cadence synthesizer produces a
  // humming placeholder, not speech. A scene whose narration is not REAL
  // speech aborts the whole render — a silent/fake-audio video must
  // never be delivered as a success.
  if (ttsResult.provider === 'local-cadence-fallback') {
    throw new Error(
      `تعذر توليد صوت الراوي الحقيقي — لم تستجب أي خدمة صوت حقيقية${ttsResult.lastErrorReason ? ` (آخر سبب: ${ttsResult.lastErrorReason})` : ''}. تحقق من مفتاح Gemini أو ElevenLabs في لوحة المالك (الأدمن) ثم حاول مرة أخرى.`,
    );
  }

  // The clip must fill its planned slot: pad the speech with trailing
  // silence up to the planned scene duration (speech itself is never cut).
  const rawAudioDur = await probeMediaDurationSec(speechWavPath);
  const targetDur = Math.max(params.scene.durationSec, rawAudioDur);

  const paddedWav = path.join(params.projectDir, `speech_pad_${params.sceneIndex}.wav`);
  await execFileAsync('ffmpeg', [
    '-y',
    '-i',
    speechWavPath,
    '-af',
    `apad=whole_dur=${targetDur.toFixed(2)}`,
    '-ac',
    '1',
    '-ar',
    '24000',
    paddedWav,
  ]);
  fs.renameSync(paddedWav, speechWavPath);

  let usedProvider = ttsResult.provider;

  // 2) Render video visual segment
  if (params.scene.type === 'narrator' && params.narratorPortraitPath && params.overlays) {
    let narratorAnimated = false;
    // v1.1.5: sanitized reason of the most recent animator failure,
    // carried into the loud failure below so it is self-diagnosing.
    let lastAnimatorReason: string | undefined;

    // v1.2.17 «وضع التمثيل الكامل»: when the project asks for full
    // acting, try the image-to-video performance FIRST (gestures,
    // expressions, body movement + lip-sync pass on top). Any failure
    // falls back to the classic lip-sync chain below for THIS scene
    // only — marked on the scene's provider tag and reported to the
    // job so the owner sees exactly which scenes acted and which
    // fell back, and why. The speech used is the scene's final
    // speech_N.wav, whatever produced it (chunked TTS / per-scene
    // TTS / the owner's own recording).
    if (params.animationMode === 'acting' && params.narratorBuffer) {
      const acting = await tryActingNarratorClip({
        sceneIndex: params.sceneIndex,
        projectDir: params.projectDir,
        narratorBuffer: params.narratorBuffer,
        speechWavPath,
        targetDur,
        genre: params.genre,
        tone: params.scene.tone,
        visualPrompt: params.scene.visualPrompt,
        aspectRatio: params.aspectRatio,
        dims: params.dims,
        sceneMp4Path,
      });
      if (acting.ok) {
        narratorAnimated = true;
        usedProvider += '+acting-i2v+lipsync-face-verified';
      } else {
        usedProvider += '+acting-fallback-lipsync';
        params.onActingFallback?.(params.sceneIndex, acting.reason);
      }
    }

    // Free-First Narrator Animator: public Hugging Face Spaces (SadTalker-API,
    // then SadTalker, then EchoMimic) using HF_TOKEN — real head/eye/lip motion at no cost,
    // with strict Face ID Lock verification before the result is accepted.
    const hfToken = process.env.HF_TOKEN?.trim();
    if (hfToken && params.narratorBuffer) {
      try {
        const animated = await animateNarratorWithFreeHfSpaces({
          token: hfToken,
          imageBuffer: params.narratorBuffer,
          audioBuffer: fs.readFileSync(speechWavPath),
          targetDur,
        });
        if (animated) {
          const rawHfPath = `${sceneMp4Path}.hf.mp4`;
          const normalizedCandPath = `${sceneMp4Path}.hfcand.mp4`;
          const framePath = `${sceneMp4Path}.hfframe.jpg`;
          try {
            fs.writeFileSync(rawHfPath, animated.videoBuffer);

            // Normalize dimensions/fps/audio for seamless concat
            await execFileAsync('ffmpeg', [
              '-y',
              '-i',
              rawHfPath,
              '-i',
              speechWavPath,
              '-vf',
              `scale=${params.dims.w}:${params.dims.h}:force_original_aspect_ratio=increase,crop=${params.dims.w}:${params.dims.h},fps=25,format=yuv420p`,
              '-map',
              '0:v',
              '-map',
              '1:a',
              '-c:v',
              'libx264',
              '-preset',
              'veryfast',
              '-crf',
              '23',
              '-c:a',
              'aac',
              '-b:a',
              '128k',
              '-shortest',
              normalizedCandPath,
            ]);

            await execFileAsync('ffmpeg', [
              '-y',
              '-i',
              normalizedCandPath,
              '-vframes',
              '1',
              framePath,
            ]);
            if (fs.existsSync(framePath)) {
              const check = await verifyFaceIdentityConsistency(
                params.narratorBuffer,
                fs.readFileSync(framePath),
              );
              if (check.matched) {
                fs.renameSync(normalizedCandPath, sceneMp4Path);
                usedProvider += `+${animated.tag}-face-verified`;
                narratorAnimated = true;
              }
            }
          } finally {
            for (const tmp of [rawHfPath, normalizedCandPath, framePath]) {
              if (fs.existsSync(tmp)) {
                try {
                  fs.unlinkSync(tmp);
                } catch {
                  // Ignore cleanup error
                }
              }
            }
          }
        }
      } catch (err) {
        // Automatic fallback to Replicate SadTalker / Wav2Lip / overlay
        // engine — failure logged + reason kept for the loud error.
        const info = logProviderError('hf free narrator animator', err);
        lastAnimatorReason = `Hugging Face: ${upstreamReasonShort(info)}`;
      }
    }

    // Primary Narrator Animator: Replicate SadTalker (using REPLICATE_API_TOKEN) with Face ID Lock
    const replicateToken = process.env.REPLICATE_API_TOKEN?.trim();
    if (!narratorAnimated && replicateToken && params.narratorBuffer) {
      try {
        // Fetch latest SadTalker model version dynamically at runtime
        let latestVersionId: string | null = null;
        for (const modelSlug of ['cjwbw/sadtalker', 'lucataco/sadtalker']) {
          try {
            const modelRes = await fetch(
              `https://api.replicate.com/v1/models/${modelSlug}`,
              {
                headers: { Authorization: `Bearer ${replicateToken}` },
                signal: AbortSignal.timeout(10000),
              },
            );
            if (modelRes.ok) {
              const modelJson = (await modelRes.json()) as {
                latest_version?: { id?: string };
              };
              if (modelJson.latest_version?.id) {
                latestVersionId = modelJson.latest_version.id;
                break;
              }
            } else {
              const info = logProviderError(
                `replicate model lookup (${modelSlug})`,
                new Error(`HTTP ${modelRes.status}`),
              );
              lastAnimatorReason = `Replicate: ${upstreamReasonShort(info)}`;
            }
          } catch (err) {
            // Try next model slug — failure logged.
            const info = logProviderError(
              `replicate model lookup (${modelSlug})`,
              err,
            );
            lastAnimatorReason = `Replicate: ${upstreamReasonShort(info)}`;
          }
        }

        if (latestVersionId) {
          const sourceImageDataUri = `data:image/png;base64,${params.narratorBuffer.toString('base64')}`;
          const drivenAudioDataUri = `data:audio/wav;base64,${fs.readFileSync(speechWavPath).toString('base64')}`;

          const createPredRes = await fetch('https://api.replicate.com/v1/predictions', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${replicateToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              version: latestVersionId,
              input: {
                source_image: sourceImageDataUri,
                driven_audio: drivenAudioDataUri,
                preprocess: 'crop',
                still: false,
                use_enhancer: true,
              },
            }),
            signal: AbortSignal.timeout(15000),
          });

          if (createPredRes.ok) {
            let pred = (await createPredRes.json()) as {
              id: string;
              status: string;
              output?: string | string[];
              error?: string | null;
              urls?: { get?: string };
            };
            const pollUrl =
              pred.urls?.get || `https://api.replicate.com/v1/predictions/${pred.id}`;
            const deadline = Date.now() + 75_000;

            while (
              Date.now() < deadline &&
              pred.status !== 'succeeded' &&
              pred.status !== 'failed' &&
              pred.status !== 'canceled'
            ) {
              await new Promise((r) => setTimeout(r, 2500));
              const pollRes = await fetch(pollUrl, {
                headers: { Authorization: `Bearer ${replicateToken}` },
                signal: AbortSignal.timeout(10000),
              });
              if (!pollRes.ok) {
                logProviderError(
                  'replicate prediction poll',
                  new Error(`HTTP ${pollRes.status}`),
                );
                break;
              }
              pred = (await pollRes.json()) as typeof pred;
            }

            if (pred.status === 'failed' || pred.status === 'canceled') {
              const info = logProviderError(
                'replicate sadtalker prediction',
                new Error(pred.error || `prediction ${pred.status}`),
              );
              lastAnimatorReason = `Replicate: ${upstreamReasonShort(info)}`;
            }

            const outputUrl = Array.isArray(pred.output) ? pred.output[0] : pred.output;
            if (pred.status === 'succeeded' && typeof outputUrl === 'string') {
              const videoRes = await fetch(outputUrl, {
                signal: AbortSignal.timeout(25000),
              });
              if (!videoRes.ok) {
                logProviderError(
                  'replicate sadtalker result download',
                  new Error(`HTTP ${videoRes.status}`),
                );
              }
              if (videoRes.ok) {
                const rawSadTalkerPath = `${sceneMp4Path}.sadtalker.mp4`;
                const normalizedCandPath = `${sceneMp4Path}.cand.mp4`;
                const framePath = `${sceneMp4Path}.frame.jpg`;
                try {
                  fs.writeFileSync(
                    rawSadTalkerPath,
                    Buffer.from(await videoRes.arrayBuffer()),
                  );

                  // Normalize dimensions/fps/audio for seamless concat
                  await execFileAsync('ffmpeg', [
                    '-y',
                    '-i',
                    rawSadTalkerPath,
                    '-i',
                    speechWavPath,
                    '-vf',
                    `scale=${params.dims.w}:${params.dims.h}:force_original_aspect_ratio=increase,crop=${params.dims.w}:${params.dims.h},fps=25,format=yuv420p`,
                    '-map',
                    '0:v',
                    '-map',
                    '1:a',
                    '-c:v',
                    'libx264',
                    '-preset',
                    'veryfast',
                    '-crf',
                    '23',
                    '-c:a',
                    'aac',
                    '-b:a',
                    '128k',
                    '-shortest',
                    normalizedCandPath,
                  ]);

                  await execFileAsync('ffmpeg', [
                    '-y',
                    '-i',
                    normalizedCandPath,
                    '-vframes',
                    '1',
                    framePath,
                  ]);
                  if (fs.existsSync(framePath)) {
                    const check = await verifyFaceIdentityConsistency(
                      params.narratorBuffer,
                      fs.readFileSync(framePath),
                    );
                    if (check.matched) {
                      fs.renameSync(normalizedCandPath, sceneMp4Path);
                      usedProvider += '+replicate-sadtalker-face-verified';
                      narratorAnimated = true;
                    }
                  }
                } finally {
                  for (const tmp of [rawSadTalkerPath, normalizedCandPath, framePath]) {
                    if (fs.existsSync(tmp)) {
                      try {
                        fs.unlinkSync(tmp);
                      } catch {
                        // Ignore cleanup error
                      }
                    }
                  }
                }
              }
            }
          } else {
            const errBody = await createPredRes.text().catch(() => '');
            const info = logProviderError(
              'replicate create prediction',
              new Error(
                `HTTP ${createPredRes.status}${errBody ? `: ${errBody}` : ''}`,
              ),
            );
            lastAnimatorReason = `Replicate: ${upstreamReasonShort(info)}`;
          }
        }
      } catch (err) {
        // Automatic fallback to Wav2Lip / built-in overlay animator —
        // failure logged + reason kept for the loud error.
        const info = logProviderError('replicate sadtalker animator', err);
        lastAnimatorReason = `Replicate: ${upstreamReasonShort(info)}`;
      }
    }

    // Secondary Fallback: Optional external free-tier Wav2Lip API with strict Face ID Lock verification
    const wav2lipUrl = process.env.WAV2LIP_API_URL?.trim();
    if (!narratorAnimated && wav2lipUrl && params.narratorBuffer) {
      try {
        const form = new FormData();
        form.append(
          'face',
          new Blob([new Uint8Array(params.narratorBuffer)], { type: 'image/png' }),
          'narrator.png',
        );
        form.append(
          'audio',
          new Blob([new Uint8Array(fs.readFileSync(speechWavPath))], { type: 'audio/wav' }),
          'speech.wav',
        );
        const res = await fetch(wav2lipUrl, {
          method: 'POST',
          body: form,
          signal: AbortSignal.timeout(25000),
        });
        if (!res.ok) {
          const info = logProviderError(
            'wav2lip animator',
            new Error(`HTTP ${res.status}`),
          );
          lastAnimatorReason = `Wav2Lip: ${upstreamReasonShort(info)}`;
        }
        if (res.ok) {
          const videoBuf = Buffer.from(await res.arrayBuffer());
          const candidatePath = `${sceneMp4Path}.cand.mp4`;
          fs.writeFileSync(candidatePath, videoBuf);
          const framePath = `${sceneMp4Path}.frame.jpg`;
          await execFileAsync('ffmpeg', ['-y', '-i', candidatePath, '-vframes', '1', framePath]);
          if (fs.existsSync(framePath)) {
            const check = await verifyFaceIdentityConsistency(
              params.narratorBuffer,
              fs.readFileSync(framePath),
            );
            fs.unlinkSync(framePath);
            if (check.matched) {
              fs.renameSync(candidatePath, sceneMp4Path);
              usedProvider += '+wav2lip-face-verified';
              narratorAnimated = true;
            } else {
              // Face ID Lock rejected drift -> fall back automatically!
              fs.unlinkSync(candidatePath);
            }
          }
        }
      } catch (err) {
        // Automatic fallback to built-in landmark-locked lip-sync engine —
        // failure logged + reason kept for the loud error.
        const info = logProviderError('wav2lip animator', err);
        lastAnimatorReason = `Wav2Lip: ${upstreamReasonShort(info)}`;
      }
    }

    if (!narratorAnimated && !overlayFallbackAllowed()) {
      // LOUD FAILURE (v1.1.3): every real animator (HF SadTalker /
      // EchoMimic, Replicate SadTalker, Wav2Lip) failed or its result
      // failed Face ID Lock verification. The still-photo overlay engine
      // must NOT silently substitute — the render aborts instead. The
      // overlay path below runs only when the owner explicitly enabled
      // DVA_ALLOW_OVERLAY_FALLBACK=1 on the server.
      throw new Error(
        `تعذر تحريك الراوي بمحرك SadTalker — لن يتم تسليم مشهد راوي بصورة ثابتة${lastAnimatorReason ? ` (آخر سبب: ${lastAnimatorReason})` : ''}. تحقق من مفاتيح التحريك (HF_TOKEN أو REPLICATE_API_TOKEN) ومفتاح Gemini في لوحة المالك (الأدمن) ثم حاول مرة أخرى.`,
      );
    }

    if (!narratorAnimated) {
      const { midRanges, wideRanges } = extractSpeechMouthIntervals(speechWavPath);
      const midExpr = buildEnableExpr(midRanges);
      const wideExpr = buildEnableExpr(wideRanges);
      const blinkTimes: Array<[number, number]> = [];
      for (let bt = 1.6; bt < targetDur - 0.3; bt += 3.2) {
        blinkTimes.push([Number(bt.toFixed(2)), Number((bt + 0.14).toFixed(2))]);
      }
      const blinkExpr = buildEnableExpr(blinkTimes);

      const moodTone =
        params.scene.tone === 'رعب'
          ? 'eq=contrast=1.12:brightness=-0.04:saturation=0.82'
          : params.scene.tone === 'حماسي'
            ? 'eq=contrast=1.08:saturation=1.12'
            : 'eq=contrast=1.04:saturation=1.04';

      // Subtle living head/breathing sway + audio-driven mouth articulation + natural eye blinks
      const filterComplex = [
        `[0:v]scale=${params.dims.w}:${params.dims.h}:force_original_aspect_ratio=increase,crop=${params.dims.w}:${params.dims.h},setsar=1,${moodTone},zoompan=z='1.02+0.015*sin(on*0.08)':x='iw/2-(iw/zoom/2)+sin(on*0.09)*4':y='ih/2-(ih/zoom/2)+cos(on*0.06)*3':d=1:s=${params.dims.w}x${params.dims.h}:fps=25[base]`,
        `[base][2:v]overlay=${params.overlays.mouthX}:${params.overlays.mouthY}:enable='${midExpr}'[m1]`,
        `[m1][3:v]overlay=${params.overlays.mouthX}:${params.overlays.mouthY}:enable='${wideExpr}'[m2]`,
        `[m2][4:v]overlay=${params.overlays.leftEyeX}:${params.overlays.leftEyeY}:enable='${blinkExpr}'[e1]`,
        `[e1][4:v]overlay=${params.overlays.rightEyeX}:${params.overlays.rightEyeY}:enable='${blinkExpr}',format=yuv420p[vout]`,
      ].join(';');

      await execFileAsync('ffmpeg', [
        '-y',
        '-loop',
        '1',
        '-t',
        targetDur.toFixed(2),
        '-i',
        params.narratorPortraitPath,
        '-i',
        speechWavPath,
        '-i',
        params.overlays.midMouthPng,
        '-i',
        params.overlays.wideMouthPng,
        '-i',
        params.overlays.blinkPng,
        '-filter_complex',
        filterComplex,
        '-map',
        '[vout]',
        '-map',
        '1:a',
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-crf',
        '24',
        '-c:a',
        'aac',
        '-b:a',
        '128k',
        '-shortest',
        sceneMp4Path,
      ]);
      usedProvider += '+face-lock-animator';
    }
  } else {
    // B-Roll scene: use scene's uploaded/existing image or generate via Free Tier AI + fallback
    const brollImgPath = path.join(params.projectDir, `broll_${params.sceneIndex}.png`);
    if (params.scene.imageUrl && params.scene.imageUrl.startsWith('data:image')) {
      const b64 = params.scene.imageUrl.split(',')[1] || '';
      fs.writeFileSync(brollImgPath, Buffer.from(b64, 'base64'));
    } else if (!fs.existsSync(brollImgPath)) {
      const imgRes = await generateBRollVisualImage({
        prompt: params.scene.visualPrompt,
        genre: params.genre,
        aspectRatio: params.aspectRatio,
        outputImagePath: brollImgPath,
      });
      usedProvider += `+${imgRes.provider}`;
    }

    const totalFrames = Math.max(25, Math.round(targetDur * 25));
    const zoomDir =
      params.sceneIndex % 2 === 0
        ? `min(zoom+0.0018,1.22)`
        : `if(eq(on,1),1.2,max(1.01,zoom-0.0016))`;
    const filter = `scale=${params.dims.w * 2}:${params.dims.h * 2}:force_original_aspect_ratio=increase,crop=${params.dims.w * 2}:${params.dims.h * 2},zoompan=z='${zoomDir}':x='iw/2-(iw/zoom/2)+sin(on*0.05)*12':y='ih/2-(ih/zoom/2)':d=${totalFrames}:s=${params.dims.w}x${params.dims.h}:fps=25,format=yuv420p`;

    // Ken Burns motion (v1.1.3): feed zoompan a SINGLE still frame and let
    // it generate the whole moving sequence. The previous `-loop 1` input
    // could leave the clip effectively frozen on some ffmpeg builds (the
    // looped input restarts zoompan's frame sequence); the single-frame
    // recipe is the canonical one and is verified to move. A post-render
    // motion check below rejects any clip that still comes out frozen.
    await execFileAsync('ffmpeg', [
      '-y',
      '-i',
      brollImgPath,
      '-i',
      speechWavPath,
      '-vf',
      filter,
      '-map',
      '0:v',
      '-map',
      '1:a',
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '24',
      '-c:a',
      'aac',
      '-b:a',
      '128k',
      '-shortest',
      sceneMp4Path,
    ]);
  }

  // Duration enforcement (v1.1.3): the finished clip must fill its planned
  // slot. If animation/encoding produced a shorter clip, freeze-pad it to
  // the planned duration so the assembled video matches the chosen length.
  let actualDurationSec = await probeMediaDurationSec(sceneMp4Path);
  if (actualDurationSec < params.scene.durationSec - 0.35) {
    actualDurationSec = await padClipToDuration(
      sceneMp4Path,
      params.scene.durationSec,
    );
  }

  // Motion enforcement (v1.1.3): a scene clip with no real motion is a
  // frozen still, not a video — fail loudly instead of shipping it.
  // (Checked BEFORE any freeze-padding distortion: padding only appends
  // at the end, and the 20%/80% samples still straddle real content.)
  if (
    !(await clipHasRealMotion(sceneMp4Path, actualDurationSec, params.projectDir))
  ) {
    throw new Error(
      `المشهد ${params.sceneIndex + 1} خرج كصورة ثابتة بدون حركة حقيقية — تم إيقاف التجهيز بدلاً من تسليم فيديو جامد. حاول مرة أخرى.`,
    );
  }

  return {
    sceneMp4Path,
    speechWavPath,
    actualDurationSec,
    provider: usedProvider,
  };
}

// Background render queue (single active worker to keep CPU smooth)
const renderQueue: Array<{ projectId: string; ownerCodeId: string; singleSceneIndex?: number }> = [];
let isWorkerRunning = false;

export function enqueueProjectRender(
  projectId: string,
  ownerCodeId: string,
  singleSceneIndex?: number,
): void {
  const alreadyQueued = renderQueue.some(
    (item) =>
      item.projectId === projectId && item.singleSceneIndex === singleSceneIndex,
  );
  if (!alreadyQueued) {
    renderQueue.push({ projectId, ownerCodeId, singleSceneIndex });
  }
  if (!isWorkerRunning) {
    void processRenderQueue();
  }
}

async function processRenderQueue(): Promise<void> {
  isWorkerRunning = true;
  while (renderQueue.length > 0) {
    const job = renderQueue.shift()!;
    try {
      await executeRenderJob(job.projectId, job.ownerCodeId, job.singleSceneIndex);
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'حدث خطأ غير متوقع أثناء التجهيز.';
      db.prepare(
        `UPDATE projects SET status = 'failed', current_stage = 'توقف عند آخر مشهد ناجح (قابل للاستكمال)', error_message = ?, updated_at = ? WHERE id = ?`,
      ).run(message, new Date().toISOString(), job.projectId);
      createNotification(
        job.ownerCodeId,
        'تنبيه أثناء تجهيز الفيديو',
        `توقف التجهيز مؤقتاً ويمكنك استكماله من آخر نقطة ناجحة: ${message}`,
        'error',
      );
    }
  }
  isWorkerRunning = false;
}

async function executeRenderJob(
  projectId: string,
  ownerCodeId: string,
  singleSceneIndex?: number,
): Promise<void> {
  const project = db
    .prepare('SELECT * FROM projects WHERE id = ? AND owner_code_id = ?')
    .get(projectId, ownerCodeId) as
    | {
        id: string;
        owner_code_id: string;
        title: string;
        genre: string;
        target_duration_min: number;
        target_duration_sec: number | null;
        aspect_ratio: '9:16' | '16:9' | '1:1';
        resolution: '360p' | '720p' | '1080p';
        captions_enabled: number;
        music_enabled: number;
        narrator_image_path: string | null;
        face_lock_json: string | null;
        scenes_json: string;
        narration_segments_json: string | null;
        narrator_animation_mode: string | null;
        last_completed_scene_index: number;
      }
    | undefined;

  if (!project) return;

  const scenes: GeneratedScene[] = JSON.parse(project.scenes_json || '[]');
  if (scenes.length === 0) {
    throw new Error('لا توجد مشاهد في المشروع بعد.');
  }

  // Pre-flight (v1.1.3): refuse loudly BEFORE rendering anything when a
  // required service key is missing — no fake renders, no charged balance.
  const preflightError = getRenderPreflightError(project);
  if (preflightError) {
    throw new Error(preflightError);
  }

  // v1.2.17: the per-project narrator animation mode. 'acting' scenes
  // try the full-acting engine first; preflight WARNINGS (e.g. acting
  // chosen but the service is not configured) never block the render —
  // they are surfaced to the owner as a notification, and every
  // affected scene is marked when it falls back to lip-sync.
  const animationMode: NarratorAnimationMode =
    project.narrator_animation_mode === 'acting' ? 'acting' : 'lipsync';
  const preflightWarnings = getRenderPreflightWarnings(project);
  if (preflightWarnings.length > 0) {
    createNotification(
      ownerCodeId,
      'تنبيه قبل إنتاج الفيديو',
      preflightWarnings.join(' '),
      'info',
    );
  }
  const actingFallbackNotes: string[] = [];
  const targetTotalSec =
    project.target_duration_sec ?? project.target_duration_min * 60;

  const projectDir = assertPathInside(
    RENDERS_DIR,
    path.join(RENDERS_DIR, project.id),
  );
  fs.mkdirSync(projectDir, { recursive: true });

  const dims = getResolutionDimensions(project.aspect_ratio, project.resolution);
  const faceLock: FaceLockProfile = project.face_lock_json
    ? JSON.parse(project.face_lock_json)
    : {
        identityHash: 'default',
        faceDescription: 'ملامح الراوي',
        skinToneHex: '#c68c6b',
        landmarks: {
          faceBox: { x: 0.28, y: 0.14, w: 0.44, h: 0.56 },
          leftEye: { x: 0.41, y: 0.36 },
          rightEye: { x: 0.59, y: 0.36 },
          noseTip: { x: 0.5, y: 0.47 },
          mouthCenter: { x: 0.5, y: 0.57 },
          mouthWidth: 0.14,
        },
      };

  // Decrypt narrator portrait temporarily inside projectDir if available
  let narratorPortraitPath: string | null = null;
  let narratorBuffer: Buffer | null = null;
  let overlays: Awaited<ReturnType<typeof createMouthAndBlinkOverlays>> | null = null;

  if (project.narrator_image_path && fs.existsSync(project.narrator_image_path)) {
    narratorBuffer = loadDecryptedUpload(project.narrator_image_path);
    const rawPortrait = path.join(projectDir, 'narrator_locked_raw.png');
    narratorPortraitPath = path.join(projectDir, 'narrator_locked_scaled.png');
    fs.writeFileSync(rawPortrait, narratorBuffer);
    await execFileAsync('ffmpeg', [
      '-y',
      '-i',
      rawPortrait,
      '-vf',
      `scale=${dims.w}:${dims.h}:force_original_aspect_ratio=increase,crop=${dims.w}:${dims.h}`,
      narratorPortraitPath,
    ]);
    overlays = await createMouthAndBlinkOverlays({
      workDir: projectDir,
      width: dims.w,
      height: dims.h,
      faceLock,
      skinToneHex: faceLock.skinToneHex,
    });
  }

  db.prepare(
    `UPDATE projects SET status = 'rendering', current_stage = 'جاري تجهيز الأصوات وتحريك المشاهد...', error_message = NULL, updated_at = ? WHERE id = ?`,
  ).run(new Date().toISOString(), project.id);

  // Render scene-by-scene with resume support.
  // v1.2.12 (owner order): (a) AUTO-RESUME — a retryable provider stop
  // (Gemini 429 quota / 5xx / timeout / network) no longer parks the job
  // waiting for a human to press «استكمال الآن»; the same scene is retried
  // automatically with growing backoff, and the stage text says so.
  // (b) SPEED — two scenes render concurrently in full renders; every
  // per-scene file is index-named (scene_N.*, speech_N.wav, broll_N.png),
  // so parallel scenes never touch each other's files.
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const isRetryableProviderError = (err: unknown): boolean => {
    const info = describeProviderError(err);
    if (
      info.code === 'API_KEY_INVALID' ||
      info.code === 'PERMISSION_DENIED' ||
      info.code === 'UNAUTHENTICATED' ||
      info.status === 400 ||
      info.status === 401 ||
      info.status === 403 ||
      info.status === 404
    ) {
      return false;
    }
    return (
      info.status === 429 ||
      info.code === 'RESOURCE_EXHAUSTED' ||
      info.code === 'TIMEOUT' ||
      info.status === null ||
      (info.status !== null && info.status >= 500)
    );
  };
  // v1.2.15 chunked TTS: filled by prepareChunkedSpeech below, once
  // the pending-scene list is known. Scenes absent from this map use
  // the classic per-scene synthesis inside renderSingleSceneClip.
  const preparedSpeech = new Map<number, string>();
  const renderSceneWithAutoResume = async (
    i: number,
  ): Promise<Awaited<ReturnType<typeof renderSingleSceneClip>>> => {
    const MAX_AUTO_RETRIES = 8;
    for (let attempt = 0; ; attempt++) {
      try {
        return await renderSingleSceneClip({
          projectId: project.id,
          ownerCodeId,
          scene: scenes[i],
          sceneIndex: i,
          preparedSpeechProvider: preparedSpeech.get(i),
          projectDir,
          narratorPortraitPath,
          narratorBuffer,
          faceLock,
          genre: project.genre,
          aspectRatio: project.aspect_ratio,
          dims,
          overlays,
          animationMode,
          onActingFallback: (sceneIndex, reason) => {
            actingFallbackNotes.push(
              `المشهد ${sceneIndex + 1} اتعمل بتحريك الشفايف بدل التمثيل الكامل — السبب: ${reason}`,
            );
            // Persist the mark on the scene itself too: scenes_json is
            // written by persistProgress after every scene, so the
            // fallback stays visible even if the lip-sync chain then
            // fails this scene loudly.
            scenes[sceneIndex].actingFallbackReason = reason;
            if (!scenes[sceneIndex].usedProvider?.includes('acting-fallback-lipsync')) {
              scenes[sceneIndex].usedProvider =
                `${scenes[sceneIndex].usedProvider || ''}+acting-fallback-lipsync`;
            }
          },
        });
      } catch (err) {
        if (attempt >= MAX_AUTO_RETRIES || !isRetryableProviderError(err)) {
          throw err;
        }
        const waitSec = Math.min(300, 45 * (attempt + 1));
        db.prepare(
          `UPDATE projects SET current_stage = ?, updated_at = ? WHERE id = ?`,
        ).run(
          `توقف مؤقت من مقدم الخدمة — استكمال تلقائي بعد ${waitSec} ثانية (محاولة ${attempt + 1} من ${MAX_AUTO_RETRIES})`,
          new Date().toISOString(),
          project.id,
        );
        await sleep(waitSec * 1000);
      }
    }
  };

  const pendingScenes: number[] = [];
  for (let i = 0; i < scenes.length; i++) {
    if (typeof singleSceneIndex === 'number' && i !== singleSceneIndex) {
      continue;
    }
    const existingClip = path.join(projectDir, `scene_${i}.mp4`);
    if (
      typeof singleSceneIndex !== 'number' &&
      scenes[i].status === 'done' &&
      fs.existsSync(existingClip) &&
      i <= project.last_completed_scene_index
    ) {
      continue;
    }
    pendingScenes.push(i);
  }

  // v1.2.16 user-speech pre-pass («تسجيلي أنا»): scenes the owner
  // narrated HIMSELF never go to TTS. Per-scene recordings (B1,
  // scene.customAudioPath) win over project-narration segments (B2).
  // The owner's audio is converted to speech_N.wav and marked as
  // prepared speech, so renderSingleSceneClip uses it verbatim.
  // A recording that cannot be read fails the render LOUDLY — the
  // owner's own voice is never silently swapped for a synthetic one.
  const userSpeechScenes = new Set<number>();
  {
    let narrationSegments: NarrationSegment[] = [];
    try {
      narrationSegments = JSON.parse(
        project.narration_segments_json || '[]',
      ) as NarrationSegment[];
    } catch {
      narrationSegments = [];
    }
    const narrationByScene = new Map(
      narrationSegments.map((s) => [s.sceneIndex, s.path]),
    );
    for (const i of pendingScenes) {
      const scene = scenes[i];
      const speechPath = path.join(projectDir, `speech_${i}.wav`);
      if (scene.customAudioPath) {
        try {
          const raw = loadDecryptedUpload(scene.customAudioPath);
          const tmpSrc = path.join(projectDir, `user_src_${i}.bin`);
          fs.writeFileSync(tmpSrc, raw);
          try {
            await convertAudioToSpeechWav(tmpSrc, speechPath);
          } finally {
            try {
              fs.unlinkSync(tmpSrc);
            } catch {
              // Ignore cleanup error
            }
          }
        } catch {
          throw new Error(
            `تعذر استخدام تسجيلك الصوتي للمشهد ${i + 1} — أعد رفع التسجيل من محرر المشهد أو احذفه ليُقال بصوت المكتبة.`,
          );
        }
        preparedSpeech.set(i, 'user-recording');
        userSpeechScenes.add(i);
      } else if (narrationByScene.has(i)) {
        const segPath = narrationByScene.get(i)!;
        try {
          const safeSeg = assertPathInside(NARRATIONS_DIR, segPath);
          await convertAudioToSpeechWav(safeSeg, speechPath);
        } catch {
          throw new Error(
            `تعذر استخدام مقطع تعليقك المسجل للمشهد ${i + 1} — أعد رفع تسجيل التعليق الكامل للمشروع أو احذفه.`,
          );
        }
        preparedSpeech.set(i, 'user-narration');
        userSpeechScenes.add(i);
      }
    }
  }

  // v1.2.15 chunked TTS pre-pass (full renders only): synthesize the
  // pending scenes' narration in large same-voice chunks so the voice
  // no longer drifts between scenes, and split each chunk back into
  // speech_N.wav files. Strictly best-effort — any scene not prepared
  // here falls back to per-scene synthesis in renderSingleSceneClip,
  // and a failure of the pre-pass itself never fails the render.
  // v1.2.16: scenes with the owner's own recording are excluded.
  if (typeof singleSceneIndex !== 'number' && pendingScenes.length >= 2) {
    try {
      const prepared = await prepareChunkedSpeech({
        pendingIndices: pendingScenes.filter((i) => !userSpeechScenes.has(i)),
        scenes,
        projectDir,
        ownerCodeId,
      });
      for (const [idx, provider] of prepared) {
        preparedSpeech.set(idx, provider);
      }
    } catch (err) {
      logProviderError('chunked tts preparation', err);
    }
  }

  let fatalError: unknown = null;
  let cursor = 0;
  const persistProgress = () => {
    let contiguous = project.last_completed_scene_index;
    while (
      contiguous + 1 < scenes.length &&
      scenes[contiguous + 1].status === 'done'
    ) {
      contiguous++;
    }
    const doneCount = scenes.filter((s) => s.status === 'done').length;
    const progressPct =
      typeof singleSceneIndex === 'number'
        ? 88
        : Math.min(85, Math.round((doneCount / scenes.length) * 85));
    db.prepare(
      `UPDATE projects
       SET scenes_json = ?, progress = ?, last_completed_scene_index = ?, current_stage = ?, updated_at = ?
       WHERE id = ?`,
    ).run(
      JSON.stringify(scenes),
      progressPct,
      contiguous,
      `تم تجهيز المشهد ${doneCount} من ${scenes.length}`,
      new Date().toISOString(),
      project.id,
    );
  };
  const sceneWorker = async () => {
    while (cursor < pendingScenes.length && !fatalError) {
      const i = pendingScenes[cursor++];
      scenes[i].status = 'rendering';
      db.prepare('UPDATE projects SET scenes_json = ?, updated_at = ? WHERE id = ?').run(
        JSON.stringify(scenes),
        new Date().toISOString(),
        project.id,
      );
      try {
        const rendered = await renderSceneWithAutoResume(i);
        scenes[i].status = 'done';
        scenes[i].durationSec = Number(rendered.actualDurationSec.toFixed(2));
        scenes[i].usedProvider = rendered.provider;
        // A re-render that now succeeds WITH acting clears the stale
        // fallback mark from an earlier attempt.
        if (
          rendered.provider.includes('+acting-') &&
          !rendered.provider.includes('acting-fallback')
        ) {
          scenes[i].actingFallbackReason = null;
        }
      } catch (err) {
        if (!fatalError) fatalError = err;
      }
      persistProgress();
    }
  };
  const concurrency = typeof singleSceneIndex === 'number' ? 1 : 2;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, pendingScenes.length) }, () =>
      sceneWorker(),
    ),
  );
  // v1.2.17: make acting fallbacks visible to the owner — which
  // scenes were produced with lip-sync instead of full acting, and
  // why. (Before the fatal-error throw: the note must survive even
  // when the fallback chain itself then failed a scene loudly.)
  if (actingFallbackNotes.length > 0) {
    createNotification(
      ownerCodeId,
      'مشاهد اكتملت بتحريك الشفايف بدل التمثيل الكامل',
      actingFallbackNotes.join('؛ '),
      'info',
    );
  }

  if (fatalError) throw fatalError;

  // Final Assembly Stage: Concatenate + Background Music Ducking + Arabic RTL Captions
  db.prepare(
    `UPDATE projects SET progress = 90, current_stage = 'جاري دمج المشاهد والموسيقى والترجمة العربية...', updated_at = ? WHERE id = ?`,
  ).run(new Date().toISOString(), project.id);

  const clipPaths: string[] = [];
  const clipDurations: number[] = [];
  for (let i = 0; i < scenes.length; i++) {
    const clipPath = path.join(projectDir, `scene_${i}.mp4`);
    if (!fs.existsSync(clipPath)) {
      throw new Error(
        `المشهد ${i + 1} غير مكتمل — أعد المحاولة لاستكمال التجهيز من آخر نقطة ناجحة.`,
      );
    }
    clipPaths.push(clipPath);
    clipDurations.push(await probeMediaDurationSec(clipPath));
  }
  const sceneCount = clipPaths.length;

  // Scene transitions (v1.1.3): scenes must flow into each other, not cut
  // hard. When the host ffmpeg supports xfade (>= 4.4) use a true
  // crossfade (video xfade + audio acrossfade with identical timing, so
  // A/V sync and caption timing stay exact). The live instance's ffmpeg
  // 4.2 has no xfade, so there every clip gets gentle fade-in/fade-out
  // edges instead — duration-preserving, no sync drift.
  const XFADE_SEC = 0.5;
  const EDGE_FADE_SEC = 0.3;
  const useXfade = sceneCount > 1 && (await ffmpegHasXfadeFilter());

  if (useXfade && typeof singleSceneIndex !== 'number') {
    // Each xfade join consumes XFADE_SEC of total length; hand that time
    // back to the clips (distributed by length) BEFORE assembling, so the
    // final-duration verification below still targets the chosen length.
    const neededTotal = targetTotalSec + (sceneCount - 1) * XFADE_SEC;
    const currentTotal = clipDurations.reduce((a, b) => a + b, 0);
    const deficit = neededTotal - currentTotal;
    if (deficit > 0.35 && currentTotal > 0) {
      for (let i = 0; i < sceneCount; i++) {
        const share = deficit * (clipDurations[i] / currentTotal);
        if (share > 0.05) {
          clipDurations[i] = await padClipToDuration(
            clipPaths[i],
            clipDurations[i] + share,
          );
        }
      }
    }
  }

  const captionSegments: Array<{ startSec: number; endSec: number; text: string }> = [];
  let cursorSec = 0;
  for (let i = 0; i < sceneCount; i++) {
    const effectiveStart = useXfade
      ? Math.max(0, cursorSec - i * XFADE_SEC)
      : cursorSec;
    captionSegments.push({
      startSec: effectiveStart,
      endSec: effectiveStart + clipDurations[i],
      text: scenes[i].text,
    });
    cursorSec += clipDurations[i];
  }
  if (useXfade) cursorSec -= (sceneCount - 1) * XFADE_SEC;

  const mergedRawMp4 = path.join(projectDir, 'merged_raw.mp4');
  if (useXfade) {
    const args: string[] = ['-y'];
    for (const p of clipPaths) args.push('-i', p);
    const filters: string[] = [];
    for (let i = 0; i < sceneCount; i++) {
      filters.push(`[${i}:v]fps=25,format=yuv420p,setsar=1[v${i}]`);
      filters.push(
        `[${i}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[a${i}]`,
      );
    }
    let vPrev = 'v0';
    let aPrev = 'a0';
    let cumSec = clipDurations[0];
    for (let k = 1; k < sceneCount; k++) {
      const offset = Math.max(0, cumSec - k * XFADE_SEC);
      const vOut = k === sceneCount - 1 ? 'vout' : `xv${k}`;
      const aOut = k === sceneCount - 1 ? 'aout' : `xa${k}`;
      filters.push(
        `[${vPrev}][v${k}]xfade=transition=fade:duration=${XFADE_SEC}:offset=${offset.toFixed(3)}[${vOut}]`,
      );
      filters.push(`[${aPrev}][a${k}]acrossfade=d=${XFADE_SEC}[${aOut}]`);
      vPrev = vOut;
      aPrev = aOut;
      cumSec += clipDurations[k];
    }
    args.push(
      '-filter_complex',
      filters.join(';'),
      '-map',
      '[vout]',
      '-map',
      '[aout]',
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '23',
      '-c:a',
      'aac',
      '-b:a',
      '160k',
      mergedRawMp4,
    );
    await execFileAsync('ffmpeg', args);
  } else if (sceneCount > 1) {
    const edgePaths: string[] = [];
    for (let i = 0; i < sceneCount; i++) {
      const dur = clipDurations[i];
      if (dur <= EDGE_FADE_SEC * 2 + 0.2) {
        edgePaths.push(clipPaths[i]);
        continue;
      }
      const edgePath = path.join(projectDir, `edge_${i}.mp4`);
      const outStart = (dur - EDGE_FADE_SEC).toFixed(3);
      await execFileAsync('ffmpeg', [
        '-y',
        '-i',
        clipPaths[i],
        '-vf',
        `fade=t=in:st=0:d=${EDGE_FADE_SEC},fade=t=out:st=${outStart}:d=${EDGE_FADE_SEC}`,
        '-af',
        `afade=t=in:st=0:d=${EDGE_FADE_SEC},afade=t=out:st=${outStart}:d=${EDGE_FADE_SEC}`,
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-crf',
        '23',
        '-c:a',
        'aac',
        '-b:a',
        '160k',
        edgePath,
      ]);
      edgePaths.push(edgePath);
    }
    const concatListPath = path.join(projectDir, 'concat.txt');
    fs.writeFileSync(
      concatListPath,
      edgePaths.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n'),
      'utf8',
    );
    await execFileAsync('ffmpeg', [
      '-y',
      '-f',
      'concat',
      '-safe',
      '0',
      '-i',
      concatListPath,
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '23',
      '-c:a',
      'aac',
      '-b:a',
      '160k',
      mergedRawMp4,
    ]);
  } else {
    fs.copyFileSync(clipPaths[0], mergedRawMp4);
  }

  const finalMp4Path = path.join(projectDir, `final_${project.id}.mp4`);
  const assPath = path.join(projectDir, 'captions.ass');
  if (project.captions_enabled === 1) {
    fs.writeFileSync(
      assPath,
      buildArabicAssSubtitles(captionSegments, dims.w, dims.h),
      'utf8',
    );
  }

  if (project.music_enabled === 1) {
    const musicWavPath = path.join(projectDir, 'bg_music.wav');
    await generateMoodBackgroundMusic(project.genre, cursorSec, musicWavPath);

    // Sidechain ducking: music lowers automatically whenever narrator speaks
    const audioFilter =
      '[1:a]asplit=2[voice][sc];[2:a][sc]sidechaincompress=threshold=0.025:ratio=6:attack=80:release=400[ducked];[voice][ducked]amix=inputs=2:duration=first:weights=1 0.35[aout]';

    if (project.captions_enabled === 1) {
      await execFileAsync('ffmpeg', [
        '-y',
        '-i',
        mergedRawMp4,
        '-i',
        mergedRawMp4,
        '-i',
        musicWavPath,
        '-vf',
        `subtitles=${assPath.replace(/:/g, '\\:')}`,
        '-filter_complex',
        audioFilter,
        '-map',
        '0:v',
        '-map',
        '[aout]',
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-crf',
        '23',
        '-c:a',
        'aac',
        '-b:a',
        '160k',
        '-shortest',
        finalMp4Path,
      ]);
    } else {
      await execFileAsync('ffmpeg', [
        '-y',
        '-i',
        mergedRawMp4,
        '-i',
        mergedRawMp4,
        '-i',
        musicWavPath,
        '-filter_complex',
        audioFilter,
        '-map',
        '0:v',
        '-map',
        '[aout]',
        '-c:v',
        'copy',
        '-c:a',
        'aac',
        '-b:a',
        '160k',
        '-shortest',
        finalMp4Path,
      ]);
    }
  } else if (project.captions_enabled === 1) {
    await execFileAsync('ffmpeg', [
      '-y',
      '-i',
      mergedRawMp4,
      '-vf',
      `subtitles=${assPath.replace(/:/g, '\\:')}`,
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '23',
      '-c:a',
      'copy',
      finalMp4Path,
    ]);
  } else {
    fs.copyFileSync(mergedRawMp4, finalMp4Path);
  }

  // FINAL VERIFICATION (v1.1.3) — full renders only, strictly BEFORE the
  // credit deduction below: the delivered MP4 must (a) contain a real
  // audio stream and (b) match the owner-chosen duration within a small
  // tolerance. Anything else throws here, the project is marked failed,
  // and the balance is never charged.
  if (typeof singleSceneIndex !== 'number') {
    const probe = await probeFinalVideo(finalMp4Path);
    if (!probe.hasAudio) {
      throw new Error(
        'الفيديو النهائي بدون صوت الراوي — تم إيقاف التسليم بدلاً من تسليم فيديو صامت. تحقق من مفاتيح الصوت في لوحة المالك (الأدمن).',
      );
    }
    const toleranceSec = Math.max(8, targetTotalSec * 0.03);
    if (
      probe.durationSec === null ||
      Math.abs(probe.durationSec - targetTotalSec) > toleranceSec
    ) {
      throw new Error(
        `مدة الفيديو النهائية (${probe.durationSec !== null ? formatDurationArabic(probe.durationSec) : 'غير معروفة'}) لا تطابق المدة المطلوبة (${formatDurationArabic(targetTotalSec)}) — تم إيقاف التسليم بدلاً من تسليم فيديو بمدة خاطئة.`,
      );
    }
  }

  // Clean up temporary decrypted portrait copy on disk
  const rawPortraitTemp = path.join(projectDir, 'narrator_locked_raw.png');
  if (fs.existsSync(rawPortraitTemp)) fs.unlinkSync(rawPortraitTemp);

  // Deduct 1 credit on initial full render completion (not single-scene re-render)
  if (typeof singleSceneIndex !== 'number') {
    db.prepare(
      `UPDATE activation_codes SET used_credits = MIN(max_credits, used_credits + 1) WHERE id = ?`,
    ).run(ownerCodeId);
  }

  db.prepare(
    `UPDATE projects
     SET status = 'completed', progress = 100, current_stage = 'تم تجهيز الفيديو الكامل بنجاح', output_video_path = ?, updated_at = ?
     WHERE id = ?`,
  ).run(finalMp4Path, new Date().toISOString(), project.id);

  createNotification(
    ownerCodeId,
    'الفيديو جاهز للمشاهدة والتحميل!',
    `تم الانتهاء من تجهيز مشروع "${project.title}" بنجاح (${formatDurationArabic(targetTotalSec)}).`,
    'success',
  );
}
