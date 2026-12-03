import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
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
  assertPathInside,
  createNotification,
  db,
  RENDERS_DIR,
  UPLOADS_DIR,
} from './db.ts';

const execFileAsync = promisify(execFile);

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

function getResolutionDimensions(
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

async function createMouthAndBlinkOverlays(params: {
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
 * Two live, free Gradio Spaces are tried in order (both verified against
 * their published /config and API info on 2026-12-03):
 *  1) kevinwang676/SadTalker — classic SadTalker (head, eyes and lips move
 *     together), legacy Gradio 3 queue protocol (/upload + /queue/join +
 *     /queue/data SSE). Inputs: [source_image, driven_audio, preprocess
 *     'crop', still_mode false, gfpgan false, batch_size 2, resolution
 *     256, pose_style 0] -> [generated video].
 *     https://huggingface.co/spaces/kevinwang676/SadTalker
 *     (The official vinthony/SadTalker Space was in an error state.)
 *  2) fffiloni/EchoMimic — audio-driven portrait animation, modern
 *     Gradio /gradio_api protocol, named endpoint /generate_video.
 *     Inputs: [image, audio, width, height, length_frames, seed,
 *     facemask_dilation, facecrop_dilation, context_frames,
 *     context_overlap, cfg, steps, sample_rate, fps, device].
 *     https://huggingface.co/spaces/fffiloni/EchoMimic
 *
 * The owner's HF_TOKEN is sent as a bearer token (queue priority where a
 * Space honours it). Any failure returns null so the caller silently
 * falls through to Replicate SadTalker / Wav2Lip / the overlay engine.
 * Public Spaces share free GPUs, so queues can exceed the deadline —
 * the fall-through is by design, not an error.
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
  if (!res.ok) return null;
  const paths = (await res.json()) as string[];
  return Array.isArray(paths) && typeof paths[0] === 'string' ? paths[0] : null;
}

/** Reads a Gradio SSE queue stream until completion / failure / deadline. */
async function hfReadQueueStream(
  res: Response,
  deadline: number,
): Promise<Array<unknown> | null> {
  if (!res.ok || !res.body) return null;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let lastEvent = '';
  try {
    while (Date.now() < deadline) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed.startsWith('event:')) {
          lastEvent = trimmed.slice('event:'.length).trim();
          continue;
        }
        if (!trimmed.startsWith('data:')) continue;
        let payload: {
          msg?: string;
          output?: { data?: Array<unknown> };
          data?: Array<unknown>;
        };
        try {
          payload = JSON.parse(trimmed.slice('data:'.length).trim()) as typeof payload;
        } catch {
          continue;
        }
        if (payload.msg === 'process_failed' || lastEvent === 'error') {
          return null;
        }
        // Legacy Gradio 3: { msg: 'process_completed', output: { data } }
        if (payload.msg === 'process_completed' && payload.output?.data) {
          return payload.output.data;
        }
        // Modern Gradio API: SSE event 'complete' carrying { data }
        if (lastEvent === 'complete' && Array.isArray(payload.data)) {
          return payload.data;
        }
      }
    }
  } catch {
    return null;
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Ignore stream cleanup errors
    }
  }
  return null;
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
  const sessionHash = crypto.randomBytes(8).toString('hex');
  const joinRes = await fetch(`${base}/queue/join`, {
    method: 'POST',
    headers: {
      ...hfAuthHeaders(params.token),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      fn_index: 0,
      session_hash: sessionHash,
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
    }),
    signal: AbortSignal.timeout(Math.min(15000, remain())),
  });
  if (!joinRes.ok) return null;

  const streamRes = await fetch(`${base}/queue/data?session_hash=${sessionHash}`, {
    headers: hfAuthHeaders(params.token),
    signal: AbortSignal.timeout(remain()),
  });
  const data = await hfReadQueueStream(streamRes, params.deadline);
  const out = data?.[0] as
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
  if (!videoRes.ok) return null;
  const buf = Buffer.from(await videoRes.arrayBuffer());
  return buf.length > 10000 ? buf : null;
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
  const joinRes = await fetch(`${base}/gradio_api/queue/generate_video`, {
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
        20,
        16000,
        24,
        'cuda',
      ],
    }),
    signal: AbortSignal.timeout(Math.min(15000, remain())),
  });
  if (!joinRes.ok) return null;
  const joinJson = (await joinRes.json()) as { event_id?: string };
  if (!joinJson.event_id) return null;

  const streamRes = await fetch(
    `${base}/gradio_api/queue/data?event_id=${joinJson.event_id}`,
    {
      headers: hfAuthHeaders(params.token),
      signal: AbortSignal.timeout(remain()),
    },
  );
  const data = await hfReadQueueStream(streamRes, params.deadline);
  const out = data?.[0] as { path?: string; url?: string } | undefined;
  if (!out) return null;
  const outUrl =
    out.url || (out.path ? `${base}/gradio_api/file/${out.path}` : null);
  if (!outUrl) return null;
  const videoRes = await fetch(outUrl, {
    headers: hfAuthHeaders(params.token),
    signal: AbortSignal.timeout(Math.min(30000, remain())),
  });
  if (!videoRes.ok) return null;
  const buf = Buffer.from(await videoRes.arrayBuffer());
  return buf.length > 10000 ? buf : null;
}

/**
 * Tries the free HF Spaces in order under one shared ~115s deadline.
 * Returns the downloaded talking-head video plus a provider tag.
 */
async function animateNarratorWithFreeHfSpaces(params: {
  token: string;
  imageBuffer: Buffer;
  audioBuffer: Buffer;
  targetDur: number;
}): Promise<{ videoBuffer: Buffer; tag: string } | null> {
  const overallDeadline = Date.now() + 115_000;
  try {
    const sad = await hfSadTalkerAnimate({
      token: params.token,
      imageBuffer: params.imageBuffer,
      audioBuffer: params.audioBuffer,
      deadline: Math.min(overallDeadline, Date.now() + 70_000),
    });
    if (sad) return { videoBuffer: sad, tag: 'hf-sadtalker-free' };
  } catch {
    // Try the next free Space
  }
  if (Date.now() < overallDeadline - 15_000) {
    try {
      const echo = await hfEchoMimicAnimate({
        token: params.token,
        imageBuffer: params.imageBuffer,
        audioBuffer: params.audioBuffer,
        targetDur: params.targetDur,
        deadline: overallDeadline,
      });
      if (echo) return { videoBuffer: echo, tag: 'hf-echomimic-free' };
    } catch {
      // Fall through to the paid/overlay chain
    }
  }
  return null;
}

async function renderSingleSceneClip(params: {
  projectId: string;
  ownerCodeId: string;
  scene: GeneratedScene;
  sceneIndex: number;
  projectDir: string;
  narratorPortraitPath: string | null;
  narratorBuffer: Buffer | null;
  faceLock: FaceLockProfile;
  genre: string;
  aspectRatio: '9:16' | '16:9' | '1:1';
  dims: { w: number; h: number };
  overlays: Awaited<ReturnType<typeof createMouthAndBlinkOverlays>> | null;
}): Promise<{ sceneMp4Path: string; speechWavPath: string; actualDurationSec: number; provider: string }> {
  const speechWavPath = path.join(params.projectDir, `speech_${params.sceneIndex}.wav`);
  const sceneMp4Path = path.join(params.projectDir, `scene_${params.sceneIndex}.mp4`);

  // 1) Synthesize Egyptian Arabic voice with emotion + fallback
  const ttsResult = await synthesizeEgyptianSpeechWav({
    text: params.scene.text,
    voiceId: params.scene.voiceId,
    tone: params.scene.tone,
    ownerCodeId: params.ownerCodeId,
    outputWavPath: speechWavPath,
  });

  // Pad WAV slightly to match scene breathing room if needed
  const rawAudioDur = await probeMediaDurationSec(speechWavPath);
  const targetDur = Math.max(rawAudioDur, Math.min(params.scene.durationSec, rawAudioDur + 1.5));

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

    // Free-First Narrator Animator: public Hugging Face Spaces (SadTalker,
    // then EchoMimic) using HF_TOKEN — real head/eye/lip motion at no cost,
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
      } catch {
        // Automatic fallback to Replicate SadTalker / Wav2Lip / overlay engine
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
            }
          } catch {
            // Try next model slug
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
              if (!pollRes.ok) break;
              pred = (await pollRes.json()) as typeof pred;
            }

            const outputUrl = Array.isArray(pred.output) ? pred.output[0] : pred.output;
            if (pred.status === 'succeeded' && typeof outputUrl === 'string') {
              const videoRes = await fetch(outputUrl, {
                signal: AbortSignal.timeout(25000),
              });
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
          }
        }
      } catch {
        // Automatic fallback to Wav2Lip / built-in overlay animator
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
      } catch {
        // Automatic fallback to built-in landmark-locked lip-sync engine
      }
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
        ? `min(zoom+0.0014,1.18)`
        : `if(eq(on,1),1.16,max(1.01,zoom-0.0012))`;
    const filter = `scale=${params.dims.w * 2}:${params.dims.h * 2}:force_original_aspect_ratio=increase,crop=${params.dims.w * 2}:${params.dims.h * 2},zoompan=z='${zoomDir}':x='iw/2-(iw/zoom/2)+sin(on*0.05)*12':y='ih/2-(ih/zoom/2)':d=${totalFrames}:s=${params.dims.w}x${params.dims.h}:fps=25,format=yuv420p`;

    await execFileAsync('ffmpeg', [
      '-y',
      '-loop',
      '1',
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

  return {
    sceneMp4Path,
    speechWavPath,
    actualDurationSec: targetDur,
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
        aspect_ratio: '9:16' | '16:9' | '1:1';
        resolution: '360p' | '720p' | '1080p';
        captions_enabled: number;
        music_enabled: number;
        narrator_image_path: string | null;
        face_lock_json: string | null;
        scenes_json: string;
        last_completed_scene_index: number;
      }
    | undefined;

  if (!project) return;

  const scenes: GeneratedScene[] = JSON.parse(project.scenes_json || '[]');
  if (scenes.length === 0) {
    throw new Error('لا توجد مشاهد في المشروع بعد.');
  }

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

  // Render scene-by-scene with resume support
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

    scenes[i].status = 'rendering';
    db.prepare('UPDATE projects SET scenes_json = ?, updated_at = ? WHERE id = ?').run(
      JSON.stringify(scenes),
      new Date().toISOString(),
      project.id,
    );

    const rendered = await renderSingleSceneClip({
      projectId: project.id,
      ownerCodeId,
      scene: scenes[i],
      sceneIndex: i,
      projectDir,
      narratorPortraitPath,
      narratorBuffer,
      faceLock,
      genre: project.genre,
      aspectRatio: project.aspect_ratio,
      dims,
      overlays,
    });

    scenes[i].status = 'done';
    scenes[i].durationSec = Number(rendered.actualDurationSec.toFixed(2));
    scenes[i].usedProvider = rendered.provider;

    const progressPct =
      typeof singleSceneIndex === 'number'
        ? 88
        : Math.min(85, Math.round(((i + 1) / scenes.length) * 85));

    db.prepare(
      `UPDATE projects
       SET scenes_json = ?, progress = ?, last_completed_scene_index = ?, current_stage = ?, updated_at = ?
       WHERE id = ?`,
    ).run(
      JSON.stringify(scenes),
      progressPct,
      Math.max(project.last_completed_scene_index, i),
      `تم تجهيز المشهد ${i + 1} من ${scenes.length}`,
      new Date().toISOString(),
      project.id,
    );
  }

  // Final Assembly Stage: Concatenate + Background Music Ducking + Arabic RTL Captions
  db.prepare(
    `UPDATE projects SET progress = 90, current_stage = 'جاري دمج المشاهد والموسيقى والترجمة العربية...', updated_at = ? WHERE id = ?`,
  ).run(new Date().toISOString(), project.id);

  const concatListPath = path.join(projectDir, 'concat.txt');
  const concatLines: string[] = [];
  const captionSegments: Array<{ startSec: number; endSec: number; text: string }> = [];
  let cursorSec = 0;

  for (let i = 0; i < scenes.length; i++) {
    const clipPath = path.join(projectDir, `scene_${i}.mp4`);
    if (fs.existsSync(clipPath)) {
      concatLines.push(`file '${clipPath.replace(/'/g, "'\\''")}'`);
      const dur = await probeMediaDurationSec(clipPath);
      captionSegments.push({
        startSec: cursorSec,
        endSec: cursorSec + dur,
        text: scenes[i].text,
      });
      cursorSec += dur;
    }
  }
  fs.writeFileSync(concatListPath, concatLines.join('\n'), 'utf8');

  const mergedRawMp4 = path.join(projectDir, 'merged_raw.mp4');
  await execFileAsync('ffmpeg', [
    '-y',
    '-f',
    'concat',
    '-safe',
    '0',
    '-i',
    concatListPath,
    '-c',
    'copy',
    mergedRawMp4,
  ]);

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
    `تم الانتهاء من تجهيز مشروع "${project.title}" بنجاح (${project.target_duration_min} دقائق).`,
    'success',
  );
}
