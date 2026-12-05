import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  logProviderError,
  upstreamReasonShort,
} from './providerErrors.ts';
import {
  type CustomVoiceRecord,
  getCustomVoiceDecryptedAudio,
  getCustomVoiceRecord,
  updateCustomVoiceClone,
} from './voices.ts';

const execFileAsync = promisify(execFile);

/**
 * Real voice cloning («صوتي المستنسخ», v1.2.16).
 *
 * A clone voice is a custom_voices row with kind='clone' whose stored
 * sample is the owner's OWN voice. Synthesis NEVER approximates it with
 * a library voice and NEVER falls back silently: the scene either
 * speaks in the owner's cloned voice or fails with a clear Arabic
 * reason. Two engines, in order:
 *
 *  1) ElevenLabs Instant Voice Cloning — used when ELEVENLABS_API_KEY
 *     is configured in the service-keys vault. The remote clone is
 *     created ONCE from the stored sample and its voice_id is cached
 *     on the profile (clone_external_id); later syntheses reuse it.
 *  2) An XTTS-v2 Gradio Space — used when XTTS_API_URL is configured.
 *     The sample is uploaded per call (zero-shot cloning); nothing is
 *     created remotely, so "activation" just marks the profile ready.
 *
 * If neither engine is configured, activation/synthesis fail loudly
 * with an Arabic message naming the missing configuration.
 */

export interface CloneEngineStatus {
  elevenlabs: boolean;
  xtts: boolean;
  any: boolean;
}

export function cloneEngineStatus(): CloneEngineStatus {
  const elevenlabs = Boolean(process.env.ELEVENLABS_API_KEY?.trim());
  const xtts = Boolean(process.env.XTTS_API_URL?.trim());
  return { elevenlabs, xtts, any: elevenlabs || xtts };
}

export const CLONE_NOT_CONFIGURED_ERROR =
  'خدمة استنساخ الصوت غير مُعدّة بعد — ادخل مفتاح ElevenLabs أو رابط خدمة XTTS (من لوحة المالك «الأدمن» ← مفاتيح الخدمات) ثم اضغط «تفعيل الاستنساخ».';

async function probeDurationSec(filePath: string): Promise<number> {
  try {
    const { stdout } = await execFileAsync('ffprobe', [
      '-v',
      'error',
      '-show_entries',
      'format=duration',
      '-of',
      'csv=p=0',
      filePath,
    ]);
    const dur = Number.parseFloat(String(stdout).trim());
    return Number.isFinite(dur) ? dur : 0;
  } catch {
    return 0;
  }
}

/** Convert any audio file to the pipeline's speech format: 24 kHz mono WAV. */
export async function convertToSpeechWav(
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

function sampleExtension(mimeType: string): string {
  if (mimeType.includes('mp3') || mimeType.includes('mpeg')) return 'mp3';
  if (mimeType.includes('mp4') || mimeType.includes('m4a')) return 'm4a';
  if (mimeType.includes('webm')) return 'webm';
  if (mimeType.includes('ogg')) return 'ogg';
  return 'wav';
}

/**
 * Make sure the profile's clone exists on the configured engine.
 * Returns the up-to-date record. Throws an Arabic Error (and persists
 * clone_status/clone_error) when activation cannot complete.
 */
export async function ensureCloneVoice(
  voiceId: string,
  ownerCodeId: string,
): Promise<CustomVoiceRecord> {
  const record = getCustomVoiceRecord(voiceId, ownerCodeId);
  if (!record) {
    throw new Error('الصوت المستنسخ غير موجود.');
  }
  if (record.kind !== 'clone') {
    throw new Error('هذا الصوت ليس صوتاً مستنسخاً.');
  }

  const engines = cloneEngineStatus();

  // Already created on ElevenLabs — the cached id is reused forever.
  if (record.cloneProvider === 'elevenlabs' && record.cloneExternalId) {
    if (record.cloneStatus !== 'ready') {
      updateCustomVoiceClone(voiceId, ownerCodeId, {
        cloneStatus: 'ready',
        cloneError: null,
      });
    }
    return getCustomVoiceRecord(voiceId, ownerCodeId) || record;
  }
  // XTTS needs no remote creation: a configured URL means ready.
  if (record.cloneProvider === 'xtts' && record.cloneStatus === 'ready') {
    return record;
  }

  if (!engines.any) {
    updateCustomVoiceClone(voiceId, ownerCodeId, {
      cloneStatus: 'not_configured',
      cloneError: CLONE_NOT_CONFIGURED_ERROR,
    });
    throw new Error(CLONE_NOT_CONFIGURED_ERROR);
  }

  if (engines.elevenlabs) {
    const apiKey = process.env.ELEVENLABS_API_KEY!.trim();
    const sample = getCustomVoiceDecryptedAudio(voiceId, ownerCodeId);
    if (!sample) {
      const msg = 'تعذر قراءة عينة الصوت المحفوظة لهذا الصوت المستنسخ.';
      updateCustomVoiceClone(voiceId, ownerCodeId, {
        cloneStatus: 'error',
        cloneError: msg,
      });
      throw new Error(msg);
    }
    try {
      const form = new FormData();
      form.append('name', record.name || 'Dream Video AI — صوتي المستنسخ');
      form.append(
        'description',
        'Owner voice clone created by Dream Video AI from an uploaded sample.',
      );
      form.append(
        'files',
        new Blob([new Uint8Array(sample.buffer)], {
          type: sample.mimeType || 'audio/wav',
        }),
        `sample.${sampleExtension(sample.mimeType)}`,
      );
      const res = await fetch('https://api.elevenlabs.io/v1/voices/add', {
        method: 'POST',
        headers: { 'xi-api-key': apiKey },
        body: form,
        signal: AbortSignal.timeout(120_000),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        const info = logProviderError(
          'elevenlabs voice cloning (create)',
          new Error(`HTTP ${res.status}${body ? `: ${body.slice(0, 300)}` : ''}`),
        );
        const msg = `تعذر إنشاء الاستنساخ على ElevenLabs (آخر سبب: ${upstreamReasonShort({ ...info, status: res.status })}). تأكد أن المفتاح له صلاحية إنشاء الأصوات وأن الخطة تسمح بالاستنساخ الفوري.`;
        updateCustomVoiceClone(voiceId, ownerCodeId, {
          cloneProvider: 'elevenlabs',
          cloneStatus: 'error',
          cloneError: msg,
        });
        throw new Error(msg);
      }
      const data = (await res.json()) as { voice_id?: string };
      if (!data.voice_id) {
        const msg = 'رد ElevenLabs من غير معرّف للصوت المستنسخ.';
        updateCustomVoiceClone(voiceId, ownerCodeId, {
          cloneProvider: 'elevenlabs',
          cloneStatus: 'error',
          cloneError: msg,
        });
        throw new Error(msg);
      }
      updateCustomVoiceClone(voiceId, ownerCodeId, {
        cloneProvider: 'elevenlabs',
        cloneExternalId: data.voice_id,
        cloneStatus: 'ready',
        cloneError: null,
      });
      return getCustomVoiceRecord(voiceId, ownerCodeId) || record;
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('تعذر')) throw err;
      const info = logProviderError('elevenlabs voice cloning (create)', err);
      const msg = `تعذر إنشاء الاستنساخ على ElevenLabs (آخر سبب: ${upstreamReasonShort(info)}).`;
      updateCustomVoiceClone(voiceId, ownerCodeId, {
        cloneProvider: 'elevenlabs',
        cloneStatus: 'error',
        cloneError: msg,
      });
      throw new Error(msg);
    }
  }

  // XTTS route: nothing to create remotely.
  updateCustomVoiceClone(voiceId, ownerCodeId, {
    cloneProvider: 'xtts',
    cloneStatus: 'ready',
    cloneError: null,
  });
  return getCustomVoiceRecord(voiceId, ownerCodeId) || record;
}

async function synthesizeViaElevenLabs(params: {
  apiKey: string;
  externalVoiceId: string;
  text: string;
  outputWavPath: string;
}): Promise<{ durationSec: number; provider: string }> {
  const res = await fetch(
    `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(params.externalVoiceId)}?output_format=mp3_44100_128`,
    {
      method: 'POST',
      headers: {
        'xi-api-key': params.apiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        text: params.text,
        model_id: 'eleven_multilingual_v2',
        voice_settings: { stability: 0.5, similarity_boost: 0.8 },
      }),
      signal: AbortSignal.timeout(180_000),
    },
  );
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    const info = logProviderError(
      'elevenlabs cloned tts',
      new Error(`HTTP ${res.status}${body ? `: ${body.slice(0, 300)}` : ''}`),
    );
    throw new Error(
      `تعذر توليد الصوت المستنسخ من ElevenLabs (آخر سبب: ${upstreamReasonShort({ ...info, status: res.status })}).`,
    );
  }
  const mp3Path = `${params.outputWavPath}.clone.mp3`;
  fs.writeFileSync(mp3Path, Buffer.from(await res.arrayBuffer()));
  try {
    await convertToSpeechWav(mp3Path, params.outputWavPath);
  } finally {
    try {
      fs.unlinkSync(mp3Path);
    } catch {
      // Ignore cleanup error
    }
  }
  const durationSec = await probeDurationSec(params.outputWavPath);
  return { durationSec, provider: 'elevenlabs-clone' };
}

/** Minimal Gradio queue-stream reader (both SSE dialects, like the
 *  animator helpers in videoPipeline): returns the completion `data`
 *  array or null. Kept local so voiceClone never imports the pipeline. */
async function readGradioStream(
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
        let jsonText: string | null = null;
        if (trimmed.startsWith('data:')) {
          jsonText = trimmed.slice('data:'.length).trim();
        } else if (trimmed.startsWith('{')) {
          jsonText = trimmed;
        }
        if (jsonText === null) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(jsonText);
        } catch {
          continue;
        }
        if (Array.isArray(parsed)) {
          if (lastEvent === 'complete') return parsed;
          continue;
        }
        const payload = parsed as {
          msg?: string;
          output?: { data?: Array<unknown> };
          data?: Array<unknown>;
        };
        if (
          payload.msg === 'process_error' ||
          payload.msg === 'queue_full' ||
          payload.msg === 'process_failed' ||
          lastEvent === 'error'
        ) {
          return null;
        }
        if (payload.msg === 'process_completed' && payload.output?.data) {
          return payload.output.data;
        }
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

async function synthesizeViaXtts(params: {
  baseUrl: string;
  sampleBuffer: Buffer;
  sampleMime: string;
  text: string;
  outputWavPath: string;
}): Promise<{ durationSec: number; provider: string }> {
  const base = params.baseUrl.replace(/\/+$/, '');
  const token = process.env.HF_TOKEN?.trim();
  const authHeaders: Record<string, string> = token
    ? { Authorization: `Bearer ${token}` }
    : {};
  const timeoutMs = 300_000;
  const deadline = Date.now() + timeoutMs;

  // 1) Normalize the sample to WAV and upload it to the Space.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dva-xtts-'));
  try {
    const rawSample = path.join(
      tmpDir,
      `sample.${sampleExtension(params.sampleMime)}`,
    );
    const wavSample = path.join(tmpDir, 'sample.wav');
    fs.writeFileSync(rawSample, params.sampleBuffer);
    await convertToSpeechWav(rawSample, wavSample);
    const sampleBytes = fs.readFileSync(wavSample);

    let uploadedPath: string | null = null;
    let apiPrefix = '';
    for (const prefix of ['/gradio_api', '']) {
      const form = new FormData();
      form.append(
        'files',
        new Blob([new Uint8Array(sampleBytes)], { type: 'audio/wav' }),
        'sample.wav',
      );
      try {
        const upRes = await fetch(`${base}${prefix}/upload`, {
          method: 'POST',
          headers: authHeaders,
          body: form,
          signal: AbortSignal.timeout(60_000),
        });
        if (upRes.ok) {
          const paths = (await upRes.json()) as string[];
          if (Array.isArray(paths) && typeof paths[0] === 'string') {
            uploadedPath = paths[0];
            apiPrefix = prefix;
            break;
          }
        }
      } catch {
        // Try the next prefix dialect.
      }
    }
    if (!uploadedPath) {
      throw new Error('تعذر رفع عينة الصوت إلى خدمة XTTS.');
    }

    // 2) Join the queue: XTTS-v2 endpoints take (text, reference audio,
    //    language). Arabic language code 'ar'.
    const sessionHash = `dva${Date.now().toString(36)}${Math.floor(
      Math.random() * 1e6,
    )}`;
    const joinRes = await fetch(`${base}${apiPrefix}/queue/join`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        data: [
          params.text,
          { path: uploadedPath, meta: { _type: 'gradio.FileData' } },
          'ar',
        ],
        fn_index: 0,
        session_hash: sessionHash,
      }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!joinRes.ok) {
      throw new Error(`خدمة XTTS رفضت طلب التوليد (HTTP ${joinRes.status}).`);
    }

    // 3) Read the queue stream until completion.
    const streamRes = await fetch(
      `${base}${apiPrefix}/queue/data?session_hash=${encodeURIComponent(sessionHash)}`,
      { headers: authHeaders, signal: AbortSignal.timeout(timeoutMs) },
    );
    const data = await readGradioStream(streamRes, deadline);
    const first = data?.[0] as
      | { path?: string; url?: string }
      | string
      | undefined;
    if (!first) {
      throw new Error('خدمة XTTS لم تُرجع أي صوت (انتهت المهلة أو فشل التوليد).');
    }
    const fileUrl =
      typeof first === 'string'
        ? first.startsWith('http')
          ? first
          : `${base}${apiPrefix}/file=${first}`
        : first.url ||
          (first.path ? `${base}${apiPrefix}/file=${first.path}` : null);
    if (!fileUrl) {
      throw new Error('تعذر تحديد رابط ملف الصوت من خدمة XTTS.');
    }
    const audioRes = await fetch(fileUrl, {
      headers: authHeaders,
      signal: AbortSignal.timeout(60_000),
    });
    if (!audioRes.ok) {
      throw new Error(`تعذر تنزيل الصوت من خدمة XTTS (HTTP ${audioRes.status}).`);
    }
    const rawOut = path.join(tmpDir, 'xtts_out.audio');
    fs.writeFileSync(rawOut, Buffer.from(await audioRes.arrayBuffer()));
    await convertToSpeechWav(rawOut, params.outputWavPath);
    const durationSec = await probeDurationSec(params.outputWavPath);
    return { durationSec, provider: 'xtts-clone' };
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup error
    }
  }
}

/**
 * Synthesize narration in the owner's cloned voice. Throws Arabic
 * Errors on ANY failure — by design there is no fallback voice for a
 * clone the user explicitly picked.
 */
export async function synthesizeClonedSpeechWav(params: {
  voiceId: string;
  ownerCodeId: string;
  text: string;
  outputWavPath: string;
}): Promise<{ durationSec: number; provider: string }> {
  const record = await ensureCloneVoice(params.voiceId, params.ownerCodeId);
  const engines = cloneEngineStatus();

  if (record.cloneProvider === 'elevenlabs' && record.cloneExternalId) {
    const apiKey = process.env.ELEVENLABS_API_KEY?.trim();
    if (!apiKey) {
      throw new Error(
        'الصوت المستنسخ موجود على ElevenLabs لكن مفتاح ElevenLabs غير مُدخل حالياً — ادخله من لوحة المالك (الأدمن).',
      );
    }
    return synthesizeViaElevenLabs({
      apiKey,
      externalVoiceId: record.cloneExternalId,
      text: params.text,
      outputWavPath: params.outputWavPath,
    });
  }

  if (record.cloneProvider === 'xtts' || engines.xtts) {
    const baseUrl = process.env.XTTS_API_URL?.trim();
    if (!baseUrl) {
      throw new Error(CLONE_NOT_CONFIGURED_ERROR);
    }
    const sample = getCustomVoiceDecryptedAudio(
      params.voiceId,
      params.ownerCodeId,
    );
    if (!sample) {
      throw new Error('تعذر قراءة عينة الصوت المحفوظة لهذا الصوت المستنسخ.');
    }
    try {
      return await synthesizeViaXtts({
        baseUrl,
        sampleBuffer: sample.buffer,
        sampleMime: sample.mimeType,
        text: params.text,
        outputWavPath: params.outputWavPath,
      });
    } catch (err) {
      if (err instanceof Error && /^تعذر|^خدمة/.test(err.message)) throw err;
      const info = logProviderError('xtts cloned tts', err);
      throw new Error(
        `تعذر توليد الصوت المستنسخ من خدمة XTTS (آخر سبب: ${upstreamReasonShort(info)}).`,
      );
    }
  }

  throw new Error(CLONE_NOT_CONFIGURED_ERROR);
}
