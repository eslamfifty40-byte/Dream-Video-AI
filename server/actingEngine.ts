import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';
import { probeMediaDurationSec } from './aiEngine.ts';
import { logProviderError } from './providerErrors.ts';

const execFileAsync = promisify(execFile);

/**
 * «التمثيل الكامل» — Full Acting Mode (v1.2.17).
 *
 * The owner rejected lip-only animation (photo + Wav2Lip: the head and
 * body never move) and ordered a narrator who ACTS — natural hand
 * gestures, changing facial expressions, body and camera movement —
 * like the video-generation reference he sent. That standard needs an
 * image-to-video model, so this module drives a public Hugging Face
 * ZeroGPU Space (Wan 2.x I2V class) with the narrator photo as the
 * first frame and produces a SILENT acting clip; the pipeline then
 * extends it (ping-pong) to the scene's speech length and runs the
 * existing Wav2Lip pass over it, so the mouth matches the real
 * Egyptian narration and the face stays the owner's photo subject.
 *
 * The Space is a SERVICE KEY (ACTING_API_URL, admin panel) so it can
 * be swapped without code changes. The client speaks the two Gradio
 * dialects used across HF Spaces:
 *  - Gradio 5/6 "call" protocol: /gradio_api/info discovery ->
 *    /gradio_api/upload -> /gradio_api/call/<endpoint> -> SSE stream.
 *    PROBED LIVE 2026-12-05 against the default candidate
 *    Upsampler/wan-2-2-14b-image-to-video (Wan 2.2 I2V): /info 200
 *    with a clean /generate_video endpoint [input_image, prompt,
 *    steps, negative_prompt, duration_seconds, guidance_scale,
 *    guidance_scale_2, seed, randomize_seed, end_image]; upload 200;
 *    call returned a real event_id and the job entered the queue
 *    (heartbeats) before erroring anonymously — ZeroGPU GPU jobs
 *    generally need the owner's HF_TOKEN, which the app sends.
 *  - Gradio 4 queue protocol: /config discovery -> /upload ->
 *    /queue/join (client session_hash) -> /queue/data SSE — the same
 *    dialect as the proven Wav2Lip animator in videoPipeline.ts.
 *
 * Endpoint/parameter mapping is DISCOVERED, not hardcoded: the first
 * file parameter takes the photo, the string parameter named like
 * "prompt" takes the acting prompt, a duration/length parameter is
 * clamped to the scene's speech length, and every other parameter
 * keeps the Space's own default.
 */

export type NarratorAnimationMode = 'lipsync' | 'acting';

export function actingEngineConfigured(): boolean {
  return Boolean(process.env.ACTING_API_URL?.trim());
}

/**
 * Normalize an owner-pasted Space reference into a direct base URL.
 * Accepts a full https://owner-name.hf.space URL or a
 * https://huggingface.co/spaces/owner/name page URL.
 */
export function actingSpaceBase(raw?: string): string | null {
  const v = (raw ?? process.env.ACTING_API_URL ?? '')
    .trim()
    .replace(/\/+$/, '');
  if (!v) return null;
  const m = /huggingface\.co\/spaces\/([^/]+)\/([^/?#]+)/i.exec(v);
  if (m) return `https://${m[1]}-${m[2]}.hf.space`.toLowerCase();
  return v;
}

export function actingTimeoutMs(): number {
  const raw = Number(process.env.DVA_ACTING_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 12 * 60_000;
}

function authHeaders(token: string): Record<string, string> {
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/** Build the (English — video models follow it best) acting prompt. */
export function buildActingPrompt(params: {
  genre: string;
  tone: string;
  visualPrompt?: string;
  aspectRatio: '9:16' | '16:9' | '1:1';
}): string {
  const moodByTone: Record<string, string> = {
    'رعب': 'tense and fearful facial expressions, startled glances, uneasy stillness between gestures',
    'حماسي': 'energetic and emphatic hand gestures, lively confident expressions',
    'حزين': 'somber, slow and gentle movements, melancholic expressions',
    'بيهمس': 'intimate and quiet, small subtle gestures, leaning slightly toward the camera',
    'بيضحك': 'cheerful, smiling and playful gestures, warm expressions',
    'بيصرخ': 'intense dramatic expressions and strong emphatic gestures',
    'هادي': 'calm, measured storytelling gestures and relaxed expressions',
  };
  const mood =
    moodByTone[params.tone] ||
    (params.genre === 'رعب' || params.genre === 'غموض وإثارة'
      ? moodByTone['رعب']
      : params.genre === 'كوميدي'
        ? moodByTone['بيضحك']
        : moodByTone['هادي']);
  const orientation =
    params.aspectRatio === '9:16'
      ? 'vertical 9:16 portrait framing'
      : params.aspectRatio === '1:1'
        ? 'square 1:1 framing'
        : 'horizontal 16:9 framing';
  const context = params.visualPrompt?.trim()
    ? ` Scene context: ${params.visualPrompt.trim().slice(0, 240)}.`
    : '';
  return (
    'The exact same person as in the photo — identical face, hairstyle, skin tone and clothes, do not change the person. ' +
    'He faces the camera and performs like a storyteller presenting to the audience: natural hand gestures while talking, ' +
    `subtle head and upper-body movement, living facial expressions — ${mood}. ` +
    'Mouth moves gently and naturally as if speaking, but the performance is silent. ' +
    `Cinematic soft lighting, shallow depth of field, photorealistic, ${orientation}, head, shoulders and hands visible.${context}`
  );
}

export function buildActingNegativePrompt(): string {
  return (
    'different person, changed face, face morphing, distorted hands, extra fingers, missing fingers, ' +
    'deformed body, cartoon, anime, painting, blurry, low quality, text, subtitles, watermark, logo'
  );
}

// ---------------------------------------------------------------------------
// Gradio client (discovery + call). Self-contained on purpose: the
// animator helpers in videoPipeline.ts are module-private, and this
// module must never import the pipeline (it is imported BY it).
// ---------------------------------------------------------------------------

interface DiscoveredParam {
  name: string;
  kind: 'file' | 'prompt' | 'negative' | 'duration' | 'seed' | 'other';
  defaultValue: unknown;
  minimum?: number;
  maximum?: number;
}

interface DiscoveredEndpoint {
  name: string; // without leading slash, e.g. 'generate_video'
  params: DiscoveredParam[];
  dialect: 'call' | 'queue';
  fnIndex?: number; // queue dialect only
}

const discoveryCache = new Map<string, DiscoveredEndpoint | null>();

function classifyParam(
  name: string,
  typeStr: string,
  component: string,
): DiscoveredParam['kind'] {
  const n = `${name} ${component}`.toLowerCase();
  if (typeStr === 'object' || /image|file|video/.test(component.toLowerCase())) {
    return 'file';
  }
  if (/negative/.test(n)) return 'negative';
  if (/prompt|caption|text/.test(n)) return 'prompt';
  if (/duration|seconds|length|frames|num_frames/.test(n)) return 'duration';
  if (/seed/.test(n)) return 'seed';
  return 'other';
}

async function discoverCallEndpoint(
  base: string,
  token: string,
): Promise<DiscoveredEndpoint | null> {
  const res = await fetch(`${base}/gradio_api/info`, {
    headers: authHeaders(token),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) return null;
  const info = (await res.json()) as {
    named_endpoints?: Record<
      string,
      {
        parameters?: Array<{
          parameter_name?: string;
          parameter_default?: unknown;
          component?: string;
          type?: { type?: string; minimum?: number; maximum?: number };
          label?: string;
        }>;
      }
    >;
  };
  const endpoints = info.named_endpoints || {};
  let best: DiscoveredEndpoint | null = null;
  let bestScore = -1;
  for (const [rawName, ep] of Object.entries(endpoints)) {
    const params: DiscoveredParam[] = (ep.parameters || []).map((p) => {
      const typeStr = String(p.type?.type || '');
      const component = String(p.component || '');
      return {
        name: String(p.parameter_name || ''),
        kind: classifyParam(
          String(p.parameter_name || p.label || ''),
          typeStr,
          component,
        ),
        defaultValue: p.parameter_default ?? null,
        minimum: typeof p.type?.minimum === 'number' ? p.type.minimum : undefined,
        maximum: typeof p.type?.maximum === 'number' ? p.type.maximum : undefined,
      };
    });
    const hasFile = params.some((p) => p.kind === 'file');
    const hasPrompt = params.some((p) => p.kind === 'prompt');
    if (!hasFile || !hasPrompt) continue;
    const lname = rawName.toLowerCase();
    let score = 0;
    if (/image_to_video|image-to-video/.test(lname)) score += 40;
    if (/generate_video/.test(lname)) score += 30;
    if (/i2v/.test(lname)) score += 25;
    if (/generate|predict|run/.test(lname)) score += 10;
    if (/upload|dims|update_task/.test(lname)) score -= 50;
    if (params.some((p) => p.kind === 'duration')) score += 5;
    if (score > bestScore) {
      bestScore = score;
      best = {
        name: rawName.replace(/^\//, ''),
        params,
        dialect: 'call',
      };
    }
  }
  return best;
}

async function discoverQueueEndpoint(
  base: string,
  token: string,
): Promise<DiscoveredEndpoint | null> {
  const res = await fetch(`${base}/config`, {
    headers: authHeaders(token),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) return null;
  const cfg = (await res.json()) as {
    components?: Array<{
      id: number;
      type: string;
      props?: { label?: string; value?: unknown; maximum?: number };
    }>;
    dependencies?: Array<{ inputs?: number[] }>;
  };
  const byId = new Map((cfg.components || []).map((c) => [c.id, c]));
  const deps = cfg.dependencies || [];
  for (let fnIndex = 0; fnIndex < deps.length; fnIndex++) {
    const inputs = deps[fnIndex].inputs || [];
    const params: DiscoveredParam[] = inputs.map((cid) => {
      const comp = byId.get(cid);
      const label = String(comp?.props?.label || '');
      const type = String(comp?.type || '');
      let kind: DiscoveredParam['kind'] = 'other';
      if (type === 'image' || type === 'file' || type === 'video') kind = 'file';
      else kind = classifyParam(label, '', type);
      return {
        name: label || `input_${cid}`,
        kind,
        defaultValue: comp?.props?.value ?? null,
        maximum:
          typeof comp?.props?.maximum === 'number'
            ? comp.props.maximum
            : undefined,
      };
    });
    if (
      params.some((p) => p.kind === 'file') &&
      params.some((p) => p.kind === 'prompt')
    ) {
      return { name: '', params, dialect: 'queue', fnIndex };
    }
  }
  return null;
}

async function discoverEndpoint(
  base: string,
  token: string,
): Promise<DiscoveredEndpoint | null> {
  if (discoveryCache.has(base)) return discoveryCache.get(base) ?? null;
  let ep: DiscoveredEndpoint | null = null;
  try {
    ep = await discoverCallEndpoint(base, token);
  } catch (err) {
    logProviderError('acting space /gradio_api/info discovery', err);
  }
  if (!ep) {
    try {
      ep = await discoverQueueEndpoint(base, token);
    } catch (err) {
      logProviderError('acting space /config discovery', err);
    }
  }
  discoveryCache.set(base, ep);
  return ep;
}

function buildCallData(
  ep: DiscoveredEndpoint,
  imageRef: unknown,
  prompt: string,
  negativePrompt: string,
  targetSec: number,
): unknown[] {
  let fileUsed = false;
  return ep.params.map((p) => {
    switch (p.kind) {
      case 'file':
        if (!fileUsed) {
          fileUsed = true;
          return imageRef;
        }
        return null; // e.g. optional end_image — leave empty
      case 'prompt':
        return prompt;
      case 'negative':
        return negativePrompt;
      case 'duration': {
        const isFrames = /frame/.test(p.name.toLowerCase());
        let v = isFrames ? Math.round(targetSec * 24) : Math.ceil(targetSec);
        if (typeof p.maximum === 'number') v = Math.min(v, p.maximum);
        if (typeof p.minimum === 'number') v = Math.max(v, p.minimum);
        if (!isFrames) v = Math.min(v, 10); // I2V Spaces rarely exceed ~10s per call
        return v;
      }
      case 'seed':
        return Math.floor(Math.random() * 2_147_483_647);
      default:
        if (/randomize/.test(p.name.toLowerCase())) return false;
        return p.defaultValue ?? null;
    }
  });
}

async function uploadToSpace(
  base: string,
  apiPrefix: string,
  token: string,
  buffer: Buffer,
  filename: string,
  mime: string,
  timeoutMs: number,
): Promise<string> {
  const form = new FormData();
  form.append('files', new Blob([new Uint8Array(buffer)], { type: mime }), filename);
  const res = await fetch(`${base}${apiPrefix}/upload`, {
    method: 'POST',
    headers: authHeaders(token),
    body: form,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`رفع صورة الراوي لخدمة التمثيل فشل (HTTP ${res.status})`);
  }
  const paths = (await res.json()) as string[];
  if (!Array.isArray(paths) || typeof paths[0] !== 'string') {
    throw new Error('خدمة التمثيل لم تُرجع مساراً للصورة المرفوعة');
  }
  return paths[0];
}

/**
 * Read a Gradio SSE stream (call or queue dialect) until the job
 * completes. Returns the output data array, or null on an explicit
 * error event / stream end. Throws only on deadline.
 */
async function readActingStream(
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
        if (trimmed.startsWith('data:')) jsonText = trimmed.slice(5).trim();
        else if (trimmed.startsWith('{')) jsonText = trimmed;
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
        if (parsed === null || typeof parsed !== 'object') {
          // Gradio sends `event: error` with `data: null` when an
          // anonymous/failed job dies — a terminal failure, not data.
          if (lastEvent === 'error') {
            logProviderError(
              'acting space stream',
              new Error('terminal error event with null payload'),
            );
            return null;
          }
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
          logProviderError(
            'acting space stream',
            new Error(
              `terminal event ${payload.msg || lastEvent}: ${JSON.stringify(payload).slice(0, 300)}`,
            ),
          );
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
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Ignore stream cleanup errors
    }
  }
  return null;
}

function extractVideoRef(data: Array<unknown>): { url?: string; path?: string } | null {
  for (const item of data) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as { video?: unknown; url?: unknown; path?: unknown };
    const inner = (obj.video as { url?: unknown; path?: unknown }) ?? obj;
    const url = typeof inner?.url === 'string' ? inner.url : undefined;
    const p = typeof inner?.path === 'string' ? inner.path : undefined;
    if (url || p) return { url, path: p };
  }
  return null;
}

async function downloadActingResult(
  base: string,
  token: string,
  ref: { url?: string; path?: string },
  timeoutMs: number,
): Promise<Buffer> {
  const candidates: string[] = [];
  if (ref.url) candidates.push(ref.url);
  const cleanPath = ref.path?.replace(/^\//, '');
  if (cleanPath) {
    candidates.push(`${base}/gradio_api/file=${cleanPath}`);
    candidates.push(`${base}/file/${cleanPath}`);
  }
  let lastStatus = 0;
  for (const url of candidates) {
    const res = await fetch(url, {
      headers: authHeaders(token),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      lastStatus = res.status;
      continue;
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 10_000) return buf;
  }
  throw new Error(
    `تنزيل مقطع التمثيل من الخدمة فشل${lastStatus ? ` (HTTP ${lastStatus})` : ''}`,
  );
}

/**
 * Generate one SILENT acting clip from the narrator photo.
 * Throws an Error with a short Arabic reason on any failure — the
 * caller (pipeline) records the reason and falls back per-scene.
 */
export async function generateActingClip(params: {
  imageBuffer: Buffer;
  prompt: string;
  negativePrompt: string;
  targetSec: number;
  token?: string;
  deadline?: number;
}): Promise<{ videoBuffer: Buffer; endpoint: string; dialect: string }> {
  const base = actingSpaceBase();
  if (!base) {
    throw new Error('رابط خدمة التمثيل الكامل (ACTING_API_URL) غير مُدخل في لوحة المالك');
  }
  const token = (params.token ?? process.env.HF_TOKEN ?? '').trim();
  const deadline = params.deadline ?? Date.now() + actingTimeoutMs();
  const remain = () => Math.max(1000, deadline - Date.now());

  const ep = await discoverEndpoint(base, token);
  if (!ep) {
    throw new Error(
      'تعذر التعرف على واجهة خدمة التمثيل (لا توجد نقطة توليد صورة-إلى-فيديو متاحة)',
    );
  }

  const apiPrefix = ep.dialect === 'call' ? '/gradio_api' : '';
  const imgPath = await uploadToSpace(
    base,
    apiPrefix,
    token,
    params.imageBuffer,
    'narrator.png',
    'image/png',
    Math.min(60_000, remain()),
  );
  const fileData = {
    path: imgPath,
    orig_name: 'narrator.png',
    mime_type: 'image/png',
    meta: { _type: 'gradio.FileData' },
  };
  const data = buildCallData(
    ep,
    fileData,
    params.prompt,
    params.negativePrompt,
    params.targetSec,
  );

  let output: Array<unknown> | null = null;
  if (ep.dialect === 'call') {
    const callRes = await fetch(`${base}/gradio_api/call/${ep.name}`, {
      method: 'POST',
      headers: { ...authHeaders(token), 'Content-Type': 'application/json' },
      body: JSON.stringify({ data }),
      signal: AbortSignal.timeout(Math.min(60_000, remain())),
    });
    if (!callRes.ok) {
      const body = await callRes.text().catch(() => '');
      throw new Error(
        `خدمة التمثيل رفضت بدء التوليد (HTTP ${callRes.status}${body ? `: ${body.slice(0, 160)}` : ''})`,
      );
    }
    const callJson = (await callRes.json()) as { event_id?: string };
    if (!callJson.event_id) {
      throw new Error('خدمة التمثيل لم تُرجع رقم مهمة');
    }
    const streamRes = await fetch(
      `${base}/gradio_api/call/${ep.name}/${callJson.event_id}`,
      {
        headers: authHeaders(token),
        signal: AbortSignal.timeout(remain()),
      },
    );
    output = await readActingStream(streamRes, deadline);
  } else {
    const sessionHash = Array.from({ length: 12 }, () =>
      Math.floor(Math.random() * 36).toString(36),
    ).join('');
    const joinRes = await fetch(`${base}/queue/join`, {
      method: 'POST',
      headers: { ...authHeaders(token), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        data,
        fn_index: ep.fnIndex ?? 0,
        session_hash: sessionHash,
      }),
      signal: AbortSignal.timeout(Math.min(60_000, remain())),
    });
    if (!joinRes.ok) {
      throw new Error(`خدمة التمثيل رفضت بدء التوليد (HTTP ${joinRes.status})`);
    }
    const streamRes = await fetch(
      `${base}/queue/data?session_hash=${encodeURIComponent(sessionHash)}`,
      {
        headers: authHeaders(token),
        signal: AbortSignal.timeout(remain()),
      },
    );
    output = await readActingStream(streamRes, deadline);
  }

  if (!output) {
    throw new Error('خدمة التمثيل لم تُكمل التوليد (انتهت المهلة أو فشلت المهمة على الخادم)');
  }
  const ref = extractVideoRef(output);
  if (!ref) {
    throw new Error('خدمة التمثيل أكملت بدون إرجاع ملف فيديو');
  }
  const videoBuffer = await downloadActingResult(
    base,
    token,
    ref,
    Math.min(120_000, remain()),
  );
  return {
    videoBuffer,
    endpoint: ep.dialect === 'call' ? ep.name : `fn_index ${ep.fnIndex}`,
    dialect: ep.dialect,
  };
}

/**
 * Extend a silent acting clip to the target duration: normalize to
 * the project dimensions/fps, then ping-pong (forward + reversed)
 * loop it. A ping-pong loop has no hard cut anywhere — the motion
 * reverses at the mirror points and the loop restart continues from
 * the first frame — so gestures never jump mid-way.
 */
export async function extendClipPingPong(params: {
  srcPath: string;
  targetSec: number;
  outPath: string;
  width: number;
  height: number;
}): Promise<void> {
  const { srcPath, targetSec, outPath, width, height } = params;
  const normFilter = `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},fps=25,format=yuv420p`;
  const srcDur = await probeMediaDurationSec(srcPath);
  if (srcDur >= targetSec - 0.05) {
    await execFileAsync('ffmpeg', [
      '-y',
      '-i',
      srcPath,
      '-vf',
      normFilter,
      '-an',
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '23',
      '-t',
      targetSec.toFixed(2),
      outPath,
    ]);
    return;
  }
  const unitPath = `${outPath}.unit.mp4`;
  try {
    await execFileAsync('ffmpeg', [
      '-y',
      '-i',
      srcPath,
      '-filter_complex',
      `[0:v]${normFilter},split[a][b];[b]reverse[r];[a][r]concat=n=2:v=1:a=0[pp]`,
      '-map',
      '[pp]',
      '-an',
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '23',
      unitPath,
    ]);
    await execFileAsync('ffmpeg', [
      '-y',
      '-stream_loop',
      '-1',
      '-i',
      unitPath,
      '-t',
      targetSec.toFixed(2),
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '23',
      '-an',
      outPath,
    ]);
  } finally {
    try {
      if (fs.existsSync(unitPath)) fs.unlinkSync(unitPath);
    } catch {
      // Ignore cleanup error
    }
  }
}
