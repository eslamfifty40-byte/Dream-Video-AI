import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { promisify } from 'node:util';
import {
  describeProviderError,
  logProviderError,
  upstreamReasonShort,
} from './providerErrors.ts';
import {
  isModelNotFoundError,
  isTransientGeminiError,
  withGeminiRetry,
} from './geminiResilience.ts';
import {
  getTextModelChain,
  getTtsModelChain,
  noteGeminiModelFailure,
  noteGeminiModelSuccess,
} from './geminiModels.ts';
import {
  BUILTIN_VOICES,
  getCustomVoiceDecryptedAudio,
  getToneDirective,
} from './voices.ts';
import { synthesizeClonedSpeechWav } from './voiceClone.ts';

const execFileAsync = promisify(execFile);

function createGeminiClient() {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) return null;
  return new GoogleGenAI({
    apiKey,
    // v1beta everywhere (v1.1.7): the current models live on v1beta —
    // on the default v1 the generation calls 404'd ("models/... is
    // not found for API version v1"). The key-validation call that
    // always worked was already on v1beta; now every client matches.
    apiVersion: 'v1beta',
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function createTtsClient() {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) return null;
  return new GoogleGenAI({
    apiKey,
    apiVersion: 'v1beta',
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

let ai = createGeminiClient();
let ttsAi = createTtsClient();

/**
 * Rebuild the Gemini clients from the CURRENT process.env.GEMINI_API_KEY.
 * Called by the runtime service-keys vault (server/serviceKeys.ts) when the
 * owner saves or clears the Gemini key from the admin panel, and once at
 * startup after vault keys are loaded — so key changes apply live with no
 * restart.
 */
export function resetGeminiClients(): void {
  ai = createGeminiClient();
  ttsAi = createTtsClient();
}

/**
 * Text-generation models are DISCOVERED, not hardcoded (v1.1.7).
 *
 * The v1.1.6 static chain (gemini-4-hydrogen → gemini-3-flash-preview
 * → gemini-2.5-flash → gemini-2.0-flash) failed end-to-end on the
 * owner's newly issued key: the primary was overloaded (503), the
 * preview model 404'd on API version v1, and Google has retired the
 * 2.5/2.0 Flash models for new users — its own 404 messages named the
 * successors (gemini-3.5-flash-lite / gemini-3.8-flash). So the chain
 * is now built per key by `getTextModelChain()` in geminiModels.ts:
 * ListModels on v1beta → preferred successors that actually exist for
 * this account → any other available flash-class model. The story is
 * still generated ONLY by Gemini — a MODEL fallback, never content.
 */

/**
 * Run one generateContent-style request against the discovered text
 * model chain, in order, until a model answers. Used by the auxiliary
 * vision/text paths (face lock, identity verify, voice profile,
 * transcription, prompt translation) that used to hardcode a single
 * model name. Key/permission failures abort the chain immediately
 * (identical for every model); 404/overload failures move to the next
 * model. Intermediate failures are logged via [provider-error]; the
 * terminal failure is rethrown unlogged so the caller's own catch
 * logs/handles it exactly once (same convention as withGeminiRetry).
 * Callers must have already established that `ai` is non-null.
 */
async function generateWithTextModelChain<T>(
  scope: string,
  makeRequest: (model: string) => Promise<T>,
  chainOverride?: readonly string[],
): Promise<T> {
  const chain = chainOverride ?? (await getTextModelChain());
  let lastErr: unknown;
  for (let i = 0; i < chain.length; i++) {
    const model = chain[i];
    try {
      const result = await makeRequest(model);
      noteGeminiModelSuccess(model, 'text');
      return result;
    } catch (err) {
      lastErr = err;
      // Chain hygiene (v1.2.0): a 429-quota / terminal-503 outcome
      // cools this model down for the next walks too.
      noteGeminiModelFailure(model, err);
      const info = describeProviderError(err);
      if (
        info.code === 'API_KEY_INVALID' ||
        info.code === 'PERMISSION_DENIED' ||
        info.status === 401 ||
        i === chain.length - 1
      ) {
        throw err;
      }
      logProviderError(`${scope} (${model})`, err);
      console.log(
        `[gemini] ${scope}: model ${model} failed — trying the next model in the chain`,
      );
    }
  }
  throw lastErr;
}

export interface FaceLockProfile {
  identityHash: string;
  embeddingVector?: number[];
  faceDescription: string;
  skinToneHex: string;
  landmarks: {
    faceBox: { x: number; y: number; w: number; h: number };
    leftEye: { x: number; y: number };
    rightEye: { x: number; y: number };
    noseTip: { x: number; y: number };
    mouthCenter: { x: number; y: number };
    mouthWidth: number;
  };
}

export interface GeneratedScene {
  id: string;
  order: number;
  type: 'narrator' | 'broll';
  text: string;
  tone: 'هادي' | 'رعب' | 'حماسي' | 'حزين' | 'بيهمس' | 'بيضحك' | 'بيصرخ';
  voiceId: string;
  visualPrompt: string;
  imageUrl?: string;
  durationSec: number;
  status: 'pending' | 'rendering' | 'done' | 'failed';
  usedProvider?: string;
  /** v1.2.17: when «التمثيل الكامل» was requested for the project but
   *  this scene fell back to lip-sync, the short Arabic reason —
   *  recorded visibly on the scene (editor badge + owner notification). */
  actingFallbackReason?: string | null;
  /** v1.2.16 (B1 «صوت المشهد من تسجيلي»): encrypted-upload path of the
   *  owner's own recorded clip for THIS scene. When set, the pipeline
   *  uses the recording verbatim as the scene's speech — no TTS. */
  customAudioPath?: string | null;
  /** Original file name of the per-scene recording (display only). */
  customAudioName?: string | null;
}

export async function analyzeFaceLockProfile(
  imageBuffer: Buffer,
  mimeType: string,
): Promise<FaceLockProfile> {
  const identityHash = crypto.createHash('sha256').update(imageBuffer).digest('hex');

  const defaultLandmarks: FaceLockProfile['landmarks'] = {
    faceBox: { x: 0.28, y: 0.14, w: 0.44, h: 0.56 },
    leftEye: { x: 0.41, y: 0.36 },
    rightEye: { x: 0.59, y: 0.36 },
    noseTip: { x: 0.5, y: 0.47 },
    mouthCenter: { x: 0.5, y: 0.57 },
    mouthWidth: 0.14,
  };

  let embeddingVector: number[] | undefined;
  let faceDescription = 'ملامح الراوي الأصلية محفوظة بالكامل';
  let skinToneHex = '#c68c6b';
  let landmarks = defaultLandmarks;

  if (ai) {
    const client = ai;
    try {
      const visionResp = await generateWithTextModelChain(
        'gemini face-lock vision analysis',
        (model) =>
          client.models.generateContent({
            model,
            contents: {
              parts: [
                {
                  inlineData: {
                    mimeType: mimeType || 'image/jpeg',
                    data: imageBuffer.toString('base64'),
                  },
                },
                {
                  text:
                    'Analyze this portrait for strict Face ID Lock and lip-sync animation. ' +
                    'Return normalized coordinates (0.0 to 1.0 relative to image width/height) for the main face bounding box, leftEye, rightEye, noseTip, mouthCenter, mouthWidth, approximate skinToneHex, and a concise Arabic description of hair/face features so identity never drifts.',
                },
              ],
            },
            config: {
              thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
              responseMimeType: 'application/json',
              responseSchema: {
                type: Type.OBJECT,
                properties: {
                  faceDescription: { type: Type.STRING },
                  skinToneHex: { type: Type.STRING },
                  faceBox: {
                    type: Type.OBJECT,
                    properties: {
                      x: { type: Type.NUMBER },
                      y: { type: Type.NUMBER },
                      w: { type: Type.NUMBER },
                      h: { type: Type.NUMBER },
                    },
                  },
                  leftEye: {
                    type: Type.OBJECT,
                    properties: { x: { type: Type.NUMBER }, y: { type: Type.NUMBER } },
                  },
                  rightEye: {
                    type: Type.OBJECT,
                    properties: { x: { type: Type.NUMBER }, y: { type: Type.NUMBER } },
                  },
                  noseTip: {
                    type: Type.OBJECT,
                    properties: { x: { type: Type.NUMBER }, y: { type: Type.NUMBER } },
                  },
                  mouthCenter: {
                    type: Type.OBJECT,
                    properties: { x: { type: Type.NUMBER }, y: { type: Type.NUMBER } },
                  },
                  mouthWidth: { type: Type.NUMBER },
                },
              },
            },
          }),
      );

      const parsed = JSON.parse(visionResp.text || '{}');
      if (parsed.faceDescription) faceDescription = parsed.faceDescription;
      if (parsed.skinToneHex) skinToneHex = parsed.skinToneHex;
      if (parsed.mouthCenter && typeof parsed.mouthCenter.x === 'number') {
        landmarks = {
          faceBox: parsed.faceBox || defaultLandmarks.faceBox,
          leftEye: parsed.leftEye || defaultLandmarks.leftEye,
          rightEye: parsed.rightEye || defaultLandmarks.rightEye,
          noseTip: parsed.noseTip || defaultLandmarks.noseTip,
          mouthCenter: parsed.mouthCenter || defaultLandmarks.mouthCenter,
          mouthWidth:
            typeof parsed.mouthWidth === 'number' && parsed.mouthWidth > 0.04
              ? parsed.mouthWidth
              : defaultLandmarks.mouthWidth,
        };
      }
    } catch (err) {
      // Safe fallback to normalized portrait geometry — but log WHY
      // Gemini vision failed so a bad key is visible in the server log.
      logProviderError('gemini face-lock vision analysis', err);
    }

    try {
      const embResp = await ai.models.embedContent({
        model: 'gemini-embedding-2',
        contents: [
          {
            parts: [
              {
                inlineData: {
                  mimeType: mimeType || 'image/jpeg',
                  data: imageBuffer.toString('base64'),
                },
              },
              { text: 'Face identity biometric reference embedding' },
            ],
          },
        ],
      });
      embeddingVector = embResp.embeddings?.[0]?.values?.slice(0, 32);
    } catch (err) {
      // Optional embedding fallback — logged for diagnosis.
      logProviderError('gemini face embedding', err);
    }
  }

  return {
    identityHash,
    embeddingVector,
    faceDescription,
    skinToneHex,
    landmarks,
  };
}

export async function verifyFaceIdentityConsistency(
  referenceBuffer: Buffer,
  candidateBuffer: Buffer,
  mimeType = 'image/jpeg',
): Promise<{ matched: boolean; score: number; reason: string }> {
  if (Buffer.compare(referenceBuffer, candidateBuffer) === 0) {
    return {
      matched: true,
      score: 1.0,
      reason: 'مطابقة كاملة 100% مع الصورة الأصلية للراوي',
    };
  }
  if (!ai) {
    return {
      matched: false,
      score: 0,
      reason: 'تعذر التحقق البصري، تم الإبقاء على الصورة الأصلية المقفولة',
    };
  }
  const client = ai;
  try {
    const resp = await generateWithTextModelChain(
      'gemini face-identity verification',
      (model) =>
        client.models.generateContent({
          model,
          contents: {
            parts: [
              { inlineData: { mimeType, data: referenceBuffer.toString('base64') } },
              { inlineData: { mimeType, data: candidateBuffer.toString('base64') } },
              {
                text: 'Compare the person in image 1 (locked reference) and image 2. Are they the exact same person with identical face shape, skin tone, hair, and features? Return JSON { matched: boolean, score: number (0 to 1), reason: string in Arabic }.',
              },
            ],
          },
          config: {
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                matched: { type: Type.BOOLEAN },
                score: { type: Type.NUMBER },
                reason: { type: Type.STRING },
              },
            },
          },
        }),
    );
    const parsed = JSON.parse(resp.text || '{}');
    return {
      matched: Boolean(parsed.matched) && (parsed.score ?? 0) >= 0.88,
      score: typeof parsed.score === 'number' ? parsed.score : 0.9,
      reason: parsed.reason || 'تم فحص الهوية البصرية',
    };
  } catch (err) {
    // FAIL-CLOSED (owner's #1 rule: the face must NEVER change). If the
    // identity check itself errors, the candidate is REJECTED and the
    // pipeline falls back to the locked original photo — never accept an
    // unverified face with an invented score. v1.1.5: the upstream reason
    // is logged and appended so a dead Gemini key is diagnosable here too.
    const info = logProviderError('gemini face-identity verification', err);
    return {
      matched: false,
      score: 0,
      reason: `تعذر التحقق من الهوية البصرية، تم رفض النتيجة والإبقاء على الصورة الأصلية المقفولة (السبب من جوجل: ${upstreamReasonShort(info)})`,
    };
  }
}

export async function transcribeEgyptianArabic(
  audioBuffer: Buffer,
  mimeType: string,
): Promise<string> {
  if (!ai) {
    throw new Error('خدمة النسخ الصوتي غير مهيأة حالياً.');
  }
  const client = ai;
  try {
    // Dedicated transcribe model first, then the discovered text chain
    // (v1.1.7) — a retired/renamed transcribe model must not kill STT.
    const transcribeChain = [
      'gemini-3.5-transcribe',
      ...(await getTextModelChain()),
    ].filter((m, i, arr) => arr.indexOf(m) === i);
    const resp = await generateWithTextModelChain(
      'gemini transcription',
      (model) =>
        client.models.generateContent({
          model,
          contents: {
            parts: [
              {
                inlineData: {
                  mimeType: mimeType || 'audio/webm',
                  data: audioBuffer.toString('base64'),
                },
              },
              {
                text: 'انسخ هذا الكلام الصوتي إلى نص عربي باللهجة المصرية الشعبية بدقة عالية وبدون أي كلمات إنجليزية.',
              },
            ],
          },
        }),
      transcribeChain,
    );
    return (resp.text || '').trim();
  } catch (err) {
    const info = logProviderError('gemini transcription', err);
    throw new Error(
      `تعذّر تحويل الصوت لنص بمحرك Gemini (السبب من جوجل: ${upstreamReasonShort(info)}).`,
    );
  }
}

export async function analyzeUploadedVoiceProfile(params: {
  audioBuffer: Buffer;
  mimeType: string;
  category: string;
}): Promise<{
  prebuiltVoice: 'Puck' | 'Charon' | 'Kore' | 'Fenrir' | 'Zephyr';
  pitchFactor: number;
  styleDescription: string;
  timbreNotes: string;
}> {
  const categoryDefaults: Record<
    string,
    {
      prebuiltVoice: 'Puck' | 'Charon' | 'Kore' | 'Fenrir' | 'Zephyr';
      pitchFactor: number;
    }
  > = {
    رجل: { prebuiltVoice: 'Puck', pitchFactor: 0.96 },
    ست: { prebuiltVoice: 'Kore', pitchFactor: 1.03 },
    طفل: { prebuiltVoice: 'Puck', pitchFactor: 1.24 },
    راوي: { prebuiltVoice: 'Fenrir', pitchFactor: 0.94 },
    رعب: { prebuiltVoice: 'Charon', pitchFactor: 0.88 },
  };
  const fallback = categoryDefaults[params.category] || categoryDefaults['راوي'];

  if (!ai) {
    return {
      ...fallback,
      styleDescription:
        'Authentic colloquial Egyptian Arabic voice persona matching user uploaded timbre.',
      timbreNotes: 'بصمة صوتية محفوظة محلياً',
    };
  }

  const client = ai;
  try {
    const resp = await generateWithTextModelChain(
      'gemini voice-profile analysis',
      (model) =>
        client.models.generateContent({
          model,
          contents: {
            parts: [
              {
                inlineData: {
                  mimeType: params.mimeType || 'audio/wav',
                  data: params.audioBuffer.toString('base64'),
                },
              },
              {
                text:
                  'Listen to this 10-30s voice sample and create a Voice Cloning profile for Egyptian Arabic TTS. ' +
                  'Pick the closest base persona from [Puck, Charon, Kore, Fenrir, Zephyr], estimate pitchFactor (0.78 to 1.32), write a detailed English voice-design styleDescription capturing timbre, speed, breathiness, age, and emotion, and write short Arabic timbreNotes.',
              },
            ],
          },
          config: {
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                prebuiltVoice: { type: Type.STRING },
                pitchFactor: { type: Type.NUMBER },
                styleDescription: { type: Type.STRING },
                timbreNotes: { type: Type.STRING },
              },
            },
          },
        }),
    );
    const parsed = JSON.parse(resp.text || '{}');
    const validVoices = ['Puck', 'Charon', 'Kore', 'Fenrir', 'Zephyr'] as const;
    const prebuiltVoice = validVoices.includes(parsed.prebuiltVoice)
      ? parsed.prebuiltVoice
      : fallback.prebuiltVoice;
    return {
      prebuiltVoice,
      pitchFactor:
        typeof parsed.pitchFactor === 'number'
          ? Math.min(1.35, Math.max(0.75, parsed.pitchFactor))
          : fallback.pitchFactor,
      styleDescription:
        parsed.styleDescription ||
        'Expressive colloquial Egyptian Arabic voice matching uploaded sample.',
      timbreNotes: parsed.timbreNotes || 'تم استنساخ البصمة الصوتية بنجاح',
    };
  } catch (err) {
    logProviderError('gemini voice-profile analysis', err);
    return {
      ...fallback,
      styleDescription:
        'Authentic colloquial Egyptian Arabic voice matching user uploaded sample.',
      timbreNotes: 'تم حفظ وتحليل العينة الصوتية',
    };
  }
}

/** Scene-count target for a video length (~8.3s per scene, 4..220). */
export function computeTargetSceneCount(totalTargetSec: number): number {
  return Math.max(4, Math.min(220, Math.round(totalTargetSec / 8.3)));
}

/**
 * Sane acceptance minimum for generated scenes (v1.2.0): a generation
 * that accumulates at least this many scenes is usable — the duration
 * calibration stretches them to the chosen length. Below it, the story
 * would be too thin and generation fails loudly WITH the numbers.
 */
export function computeMinAcceptableScenes(targetSceneCount: number): number {
  return Math.max(3, Math.floor(targetSceneCount * 0.6));
}

type RawGeneratedScene = {
  type?: string;
  text?: string;
  tone?: string;
  visualPrompt?: string;
  durationSec?: number;
};

export async function generateFullLengthScenes(params: {
  storyText: string;
  genre: string;
  targetDurationSec: number;
  defaultVoiceId: string;
}): Promise<GeneratedScene[]> {
  const totalTargetSec = Math.round(params.targetDurationSec);
  // Internally split the video into coherent ~8s scenes (narrator + B-roll intercut)
  const targetSceneCount = computeTargetSceneCount(totalTargetSec);

  const normalizeScenes = (
    rawScenes: Array<{
      type?: string;
      text?: string;
      tone?: string;
      visualPrompt?: string;
      durationSec?: number;
    }>,
  ): GeneratedScene[] => {
    const validTones = [
      'هادي',
      'رعب',
      'حماسي',
      'حزين',
      'بيهمس',
      'بيضحك',
      'بيصرخ',
    ] as const;

    const seenTexts = new Set<string>();
    const mapped: GeneratedScene[] = rawScenes.map((s, idx) => {
      const tone = validTones.includes(s.tone as (typeof validTones)[number])
        ? (s.tone as GeneratedScene['tone'])
        : params.genre === 'رعب'
          ? 'رعب'
          : params.genre === 'كوميدي'
            ? 'بيضحك'
            : 'هادي';

      let cleanedText = (s.text || '').replace(/[a-zA-Z]{3,}/g, '').trim();
      const normKey = cleanedText.replace(/[^\u0600-\u06FF0-9]+/g, '');
      if (!cleanedText || seenTexts.has(normKey)) {
        cleanedText = `في المشهد رقم ${idx + 1} بتتطور الأحداث بسرعة وبنكتشف تفصيلة جديدة بتغيّر مسار الحكاية تماماً.`;
      }
      seenTexts.add(cleanedText.replace(/[^\u0600-\u06FF0-9]+/g, ''));

      return {
        id: `sc_${crypto.randomUUID().slice(0, 8)}`,
        order: idx,
        type: s.type === 'broll' ? 'broll' : 'narrator',
        text: cleanedText,
        tone,
        voiceId: params.defaultVoiceId || 'tarek',
        visualPrompt:
          s.visualPrompt ||
          `مشهد سينمائي درامي ${params.genre} بإضاءة درامية معبّرة رقم ${idx + 1}`,
        durationSec:
          typeof s.durationSec === 'number'
            ? Math.min(10, Math.max(6, Math.round(s.durationSec)))
            : 8,
        status: 'pending',
      };
    });

    // Calibrate exact sum to match 5 / 7 / 10 minutes
    const currentSum = mapped.reduce((acc, item) => acc + item.durationSec, 0);
    if (currentSum > 0 && Math.abs(currentSum - totalTargetSec) > 10) {
      const scale = totalTargetSec / currentSum;
      for (const sc of mapped) {
        sc.durationSec = Math.max(5, Math.min(12, Math.round(sc.durationSec * scale)));
      }
    }
    const afterScale = mapped.reduce((acc, item) => acc + item.durationSec, 0);
    if (mapped.length > 0 && afterScale !== totalTargetSec) {
      const diff = totalTargetSec - afterScale;
      mapped[mapped.length - 1].durationSec = Math.max(
        5,
        mapped[mapped.length - 1].durationSec + diff,
      );
    }

    return mapped;
  };

  // LOUD FAILURE (v1.1.3): the script is generated ONLY by Gemini.
  // There is deliberately NO local fallback builder: the previous one
  // silently turned the user's raw prompt/instructions into "scenes",
  // which shipped as a garbage video that still charged the balance.
  // If Gemini is unavailable or under-delivers, scene generation fails
  // here with a clear Arabic error and nothing is rendered or charged.
  if (!ai) {
    throw new Error(
      'مفتاح Gemini غير مُدخل — ادخله من لوحة المالك (الأدمن) قبل تجهيز مشاهد القصة.',
    );
  }

  const minAcceptableScenes = computeMinAcceptableScenes(targetSceneCount);

  // CHUNKED GENERATION (v1.2.0): one giant generateContent call was
  // all-or-nothing — when it finally succeeded on a fallback model it
  // could still return too few scenes and the whole story was refused
  // («لم يُنتج مشاهد كافية»). Now the story is generated in sequential
  // parts of ~9 scenes; each part is asked for its own chunk with the
  // story-so-far as context, parts ACCUMULATE, a short part gets ONE
  // corrective follow-up for the missing remainder, and acceptance is
  // judged on the accumulated total against the sane minimum — with
  // every count logged (target / per-part / accumulated / decision).
  const SCENE_CHUNK_SIZE = 9;
  const partSizes: number[] = [];
  for (let left = targetSceneCount; left > 0; left -= SCENE_CHUNK_SIZE) {
    partSizes.push(Math.min(SCENE_CHUNK_SIZE, left));
  }

  const priorContextBlock = (prior: RawGeneratedScene[]): string => {
    if (prior.length === 0) return '';
    const tail = prior.slice(-3);
    const lines = tail
      .map(
        (s, i) =>
          `- مشهد ${prior.length - tail.length + i + 1}: ${(s.text || '').trim()}`,
      )
      .join('\n');
    return `\nآخر مشاهد اتكتبت من القصة (كمّل من بعدها مباشرة، وممنوع تكرار أي حدث أو جملة منها أو من أي مشهد قبلها):\n${lines}\n`;
  };

  const buildPartPrompt = (
    partIndex: number,
    wantCount: number,
    prior: RawGeneratedScene[],
  ): string => {
    const partCount = partSizes.length;
    const startNo = prior.length + 1;
    const endNo = prior.length + wantCount;
    let chunkDirective: string;
    if (partCount === 1) {
      chunkDirective = `قسّم القصة داخلياً إلى حوالي ${targetSceneCount} مشاهد مترابطة بتسلسل درامي مشوّق يملأ ${totalTargetSec} ثانية كاملة (كل مشهد من 7 إلى 10 ثواني)، من البداية للتصاعد للذروة للحل والنهاية الكاملة.`;
    } else if (partIndex === 0) {
      chunkDirective = `ده الجزء ${partIndex + 1} من ${partCount} من القصة: اكتب أول ${wantCount} مشاهد فقط (المشاهد من 1 إلى ${endNo}) — بداية القصة والتشويق الأول، وسيب الأحداث مفتوحة عشان الأجزاء اللي جاية تكمّلها (ممنوع تختم القصة هنا).`;
    } else if (partIndex === partCount - 1) {
      chunkDirective = `ده الجزء ${partIndex + 1} الأخير من ${partCount} من القصة: اكتب ${wantCount} مشاهد جديدة فقط (المشاهد من ${startNo} إلى ${endNo}) تكمّل القصة من حيث انتهت، واختمها بنهاية كاملة ومرضية في المشهد الأخير.`;
    } else {
      chunkDirective = `ده الجزء ${partIndex + 1} من ${partCount} من القصة: اكتب ${wantCount} مشاهد جديدة فقط (المشاهد من ${startNo} إلى ${endNo}) تكمّل القصة من حيث انتهت وتطوّر الأحداث للتصاعد، من غير ما تختم القصة (الخاتمة في الجزء الأخير).`;
    }
    return `أنت مخرج وسيناريست محترف بتكتب قصص كاملة باللهجة المصرية الشعبية الأصيلة فقط (عامية مصرية قاهرية 100% — ممنوع تماماً الفصحى وممنوع أي حروف أو كلمات إنجليزية في نص الكلام).

فكرة القصة من المستخدم:
"""
${params.storyText}
"""

النوع الفني: ${params.genre}
المدة النهائية المطلوبة للفيديو بالكامل: ${totalTargetSec} ثانية بالتمام، وعدد مشاهد القصة كلها حوالي ${targetSceneCount} مشهد.
قواعد صارمة لمنع التكرار والحشو:
- يُمنع منعاً باتاً تكرار أي جملة أو إعادة صياغة نفس الفكرة أو استخدام أي عبارات حشو متكررة.
- كل مشهد لازم يقدّم حدث جديد أو تفصيلة بصرية أو حوار جديد بيدفع القصة للأمام من البداية للتصاعد للذروة للحل.
${priorContextBlock(prior)}
المطلوب:
${chunkDirective}
بدّل بذكاء بين مشاهد "narrator" (الراوي يحكي قدام الكاميرا بتعبيرات وجهه) ومشاهد "broll" (لقطات سينمائية مصوّرة للأحداث والراوي مستمر في الحكي فوقها)، بحيث يرجع الراوي كل شوية زي مونتاج يوتيوب وتيك توك الاحترافي.
لكل مشهد اكتب:
- type: "narrator" أو "broll"
- text: جملتين فريدتين باللهجة المصرية الشعبية القوية والمؤثرة (حوالي 18-28 كلمة تناسب 8 ثواني كلام، بدون أي تكرار).
- tone: واحدة فقط من: "هادي" | "رعب" | "حماسي" | "حزين" | "بيهمس" | "بيضحك" | "بيصرخ"
- visualPrompt: وصف تفصيلي فريد للمشهد البصري بالعربية لو كان broll (أو تعبير وجه الراوي لو كان narrator)
- durationSec: رقم من 7 إلى 10.`;
  };

  const buildRemainderPrompt = (
    missingCount: number,
    prior: RawGeneratedScene[],
  ): string => `أنت مخرج وسيناريست محترف بتكتب قصص كاملة باللهجة المصرية الشعبية الأصيلة فقط (عامية مصرية قاهرية 100% — ممنوع الفصحى وممنوع أي كلمات إنجليزية في نص الكلام).

فكرة القصة من المستخدم:
"""
${params.storyText}
"""

النوع الفني: ${params.genre}
القصة اتكتب منها ${prior.length} مشهد ولسه ناقصها ${missingCount} مشاهد عشان تكتمل.
${priorContextBlock(prior)}
المطلوب: اكتب ${missingCount} مشاهد جديدة فقط تكمّل القصة من آخر مشهد وتدفعها لقدام بأحداث جديدة تماماً (ممنوع تكرار أي حدث أو جملة سابقة)، وبدّل بين "narrator" و"broll" زي المونتاج الاحترافي.
لكل مشهد اكتب:
- type: "narrator" أو "broll"
- text: جملتين فريدتين باللهجة المصرية الشعبية (حوالي 18-28 كلمة، بدون أي تكرار).
- tone: واحدة فقط من: "هادي" | "رعب" | "حماسي" | "حزين" | "بيهمس" | "بيضحك" | "بيصرخ"
- visualPrompt: وصف تفصيلي فريد للمشهد البصري بالعربية
- durationSec: رقم من 7 إلى 10.`;

  // One chain walk for ONE part (v1.2.0): walks the discovered model
  // chain under a shared ~90s deadline — a single part can never burn
  // minutes on quota Retry-After sleeps again (the 2026-12-03 live log
  // walked 503s and 60s quota waits across 15 models). Per-model
  // transient retries stay short (maxAttempts 2, Retry-After capped at
  // ~10s); 429/terminal-503 outcomes cool the model down via chain
  // hygiene; key/permission failures abort immediately. Returns a
  // result object instead of throwing so the caller can accumulate the
  // parts that DID succeed and judge the total at the end.
  const SCENE_WALK_BUDGET_MS = 90_000;
  type SceneChainResult =
    | { ok: true; scenes: RawGeneratedScene[] }
    | {
        ok: false;
        kind: 'key' | 'exhausted';
        reason: string;
        lastWasTransient: boolean;
      };

  const callSceneChain = async (
    promptText: string,
  ): Promise<SceneChainResult> => {
    const client = ai;
    if (!client) {
      return {
        ok: false,
        kind: 'key',
        reason: 'GEMINI_API_KEY missing',
        lastWasTransient: false,
      };
    }
    const deadline = Date.now() + SCENE_WALK_BUDGET_MS;
    const modelChain = await getTextModelChain();
    let lastReason = '';
    let lastWasTransient = false;
    for (const model of modelChain) {
      if (Date.now() >= deadline) {
        console.log(
          `[gemini] scene-generation chain walk hit its ${Math.round(SCENE_WALK_BUDGET_MS / 1000)}s budget — stopping the walk`,
        );
        break;
      }
      try {
        const resp = await withGeminiRetry(
          `gemini scene-generation (${model})`,
          () =>
            client.models.generateContent({
              model,
              contents: promptText,
              config: {
                // thinkingLevel exists on gemini-4-hydrogen + the
                // Gemini 3.x models; older fallbacks reject it, so it
                // is only sent where supported.
                ...(model === 'gemini-4-hydrogen' || model.startsWith('gemini-3-')
                  ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
                  : {}),
                responseMimeType: 'application/json',
                responseSchema: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      type: { type: Type.STRING },
                      text: { type: Type.STRING },
                      tone: { type: Type.STRING },
                      visualPrompt: { type: Type.STRING },
                      durationSec: { type: Type.NUMBER },
                    },
                  },
                },
              },
            }),
          { maxAttempts: 2, deadlineMs: deadline, maxRetryAfterMs: 10_000 },
        );
        const parsedPart: unknown = JSON.parse(resp.text || '[]');
        noteGeminiModelSuccess(model, 'text');
        console.log(
          `[gemini] scene-generation succeeded with model ${model}`,
        );
        return {
          ok: true,
          scenes: Array.isArray(parsedPart)
            ? (parsedPart as RawGeneratedScene[])
            : [],
        };
      } catch (err) {
        const info = logProviderError(`gemini scene-generation (${model})`, err);
        if (
          info.code === 'API_KEY_INVALID' ||
          info.code === 'PERMISSION_DENIED' ||
          info.status === 401
        ) {
          return {
            ok: false,
            kind: 'key',
            reason: upstreamReasonShort(info),
            lastWasTransient: false,
          };
        }
        // 404 (model does not exist) or an overload/quota failure that
        // outlived its retries: cool the model down if it qualifies,
        // remember the reason, and move to the next model.
        noteGeminiModelFailure(model, err);
        if (isModelNotFoundError(err)) {
          console.log(
            `[gemini] scene-generation model ${model} not found — moving to the next model in the chain`,
          );
        }
        lastReason = upstreamReasonShort(info);
        lastWasTransient = isTransientGeminiError(err);
      }
    }
    return { ok: false, kind: 'exhausted', reason: lastReason, lastWasTransient };
  };

  console.log(
    `[scenes] generation started: target ${targetSceneCount} scenes for ${totalTargetSec}s, minimum acceptable ${minAcceptableScenes}, parts ${partSizes.join('+')}`,
  );

  const accumulated: RawGeneratedScene[] = [];
  let keyFailureReason = '';
  let lastChainReason = '';
  let lastChainWasTransient = false;

  for (let p = 0; p < partSizes.length; p++) {
    const want = partSizes[p];
    const res = await callSceneChain(buildPartPrompt(p, want, accumulated));
    if (!res.ok) {
      if (res.kind === 'key') {
        keyFailureReason = res.reason;
        break;
      }
      lastChainReason = res.reason;
      lastChainWasTransient = res.lastWasTransient;
      console.error(
        `[scenes] part ${p + 1}/${partSizes.length}: chain exhausted (${res.reason}) — accumulated so far ${accumulated.length}/${targetSceneCount}; continuing with the next part`,
      );
      continue;
    }
    accumulated.push(...res.scenes);
    console.log(
      `[scenes] part ${p + 1}/${partSizes.length}: requested ${want}, got ${res.scenes.length} (accumulated ${accumulated.length}/${targetSceneCount})`,
    );
    // A part that under-delivers gets ONE corrective follow-up asking
    // only for the missing remainder — never a total failure.
    const missing = want - res.scenes.length;
    if (missing >= 2) {
      const fix = await callSceneChain(
        buildRemainderPrompt(missing, accumulated),
      );
      if (fix.ok) {
        accumulated.push(...fix.scenes);
        console.log(
          `[scenes] part ${p + 1} corrective follow-up: requested ${missing}, got ${fix.scenes.length} (accumulated ${accumulated.length}/${targetSceneCount})`,
        );
      } else if (fix.kind === 'key') {
        keyFailureReason = fix.reason;
        break;
      } else {
        lastChainReason = fix.reason;
        lastChainWasTransient = fix.lastWasTransient;
        console.error(
          `[scenes] part ${p + 1} corrective follow-up failed (${fix.reason}) — keeping the accumulated scenes`,
        );
      }
    }
  }

  if (keyFailureReason) {
    throw new Error(
      `تعذّر توليد سيناريو القصة بمحرك Gemini (السبب من جوجل: ${keyFailureReason}) — تحقق من مفتاح Gemini في لوحة المالك (الأدمن) ومن اتصال الإنترنت، ثم حاول مرة أخرى.`,
    );
  }

  console.log(
    `[scenes] generation finished: obtained ${accumulated.length} scenes, target ${targetSceneCount}, minimum ${minAcceptableScenes}`,
  );

  // Loud failure ONLY when the accumulated total is below the sane
  // minimum — and the message carries the actual numbers.
  if (accumulated.length < minAcceptableScenes) {
    if (lastChainWasTransient) {
      throw new Error(
        `تعذّر توليد سيناريو القصة بمحرك Gemini — جوجل مضغوطة دلوقتي (السبب من جوجل: ${lastChainReason}) — اتجمع ${accumulated.length} مشهد فقط من ${targetSceneCount} مطلوبة (الحد الأدنى ${minAcceptableScenes})، حاول بعد دقيقة.`,
      );
    }
    throw new Error(
      `محرك Gemini أنتج ${accumulated.length} مشهد فقط من ${targetSceneCount} مطلوبة لبناء القصة (الحد الأدنى للقبول ${minAcceptableScenes} مشهد) — حاول مرة أخرى، وإذا تكرر الأمر فراجع مفتاح Gemini في لوحة المالك (الأدمن).`,
    );
  }

  console.log(
    `[scenes] ACCEPTED: ${accumulated.length} scenes (target ${targetSceneCount}, minimum ${minAcceptableScenes})`,
  );

  return normalizeScenes(accumulated.slice(0, targetSceneCount));
}
/**
 * Generates Egyptian Arabic speech WAV with automatic Free-Tier Fallback Chain:
 * 1) Gemini TTS models DISCOVERED for this key via ListModels (v1.1.7;
 *    names containing "tts", 3.8-flash-tts class first) — each with
 *    quick transient retries, skipping missing/overloaded models fast.
 *    The v1.1.6 static tail (Gemini 2.5 Flash/Pro Preview TTS) was
 *    dropped: those models are retired for newly issued keys.
 * 2) Optional ElevenLabs Free Tier (if ELEVENLABS_API_KEY is configured)
 * 3) Expressive local WAV formant synthesizer fallback (never fails)
 */
export async function synthesizeEgyptianSpeechWav(params: {
  text: string;
  voiceId: string;
  tone: string;
  ownerCodeId: string;
  outputWavPath: string;
}): Promise<{ durationSec: number; provider: string; lastErrorReason?: string }> {
  const builtin = BUILTIN_VOICES.find((v) => v.id === params.voiceId);
  let customProfile:
    | {
        prebuiltVoice: 'Puck' | 'Charon' | 'Kore' | 'Fenrir' | 'Zephyr';
        pitchFactor: number;
        styleDescription: string;
      }
    | undefined;

  if (!builtin && params.voiceId.startsWith('cv_')) {
    const custom = getCustomVoiceDecryptedAudio(params.voiceId, params.ownerCodeId);
    if (custom) {
      // v1.2.16: a REAL clone voice («صوتي المستنسخ») is synthesized by
      // the cloning engine ONLY. Any failure throws an honest Arabic
      // error — a clone the user picked is never silently replaced by
      // a library/profile voice or the local cadence placeholder.
      if (custom.record.kind === 'clone') {
        return synthesizeClonedSpeechWav({
          voiceId: params.voiceId,
          ownerCodeId: params.ownerCodeId,
          text: params.text,
          outputWavPath: params.outputWavPath,
        });
      }
      customProfile = custom.record.voiceProfile;
    }
  }

  const prebuiltVoice =
    builtin?.prebuiltVoice || customProfile?.prebuiltVoice || 'Fenrir';
  const pitchFactor = builtin?.pitchFactor || customProfile?.pitchFactor || 1.0;
  const baseStyle =
    builtin?.styleBase ||
    customProfile?.styleDescription ||
    'Natural Egyptian Arabic storyteller.';
  const toneDir = getToneDirective(params.tone);
  const combinedPitch = Math.min(1.32, Math.max(0.78, pitchFactor * toneDir.pitchAdjust));
  const rawTempWav = `${params.outputWavPath}.raw.wav`;

  const applyPitchAndNormalize = async (inputWav: string) => {
    const tempo = Math.min(1.2, Math.max(0.85, toneDir.tempoAdjust / combinedPitch));
    const filter =
      Math.abs(combinedPitch - 1.0) > 0.02
        ? `asetrate=24000*${combinedPitch.toFixed(3)},atempo=${tempo.toFixed(3)},aresample=24000`
        : 'aresample=24000';
    await execFileAsync('ffmpeg', [
      '-y',
      '-i',
      inputWav,
      '-af',
      filter,
      '-ac',
      '1',
      '-ar',
      '24000',
      params.outputWavPath,
    ]);
    if (fs.existsSync(inputWav)) fs.unlinkSync(inputWav);
  };

  // Sanitized reason of the most recent REAL provider failure, surfaced
  // by the caller when every real TTS provider failed (v1.1.5).
  let lastErrorReason: string | undefined;

  // Attempt 1: Gemini TTS models with quick transient retries and
  // model fallback. The chain comes from ListModels discovery for
  // THIS key (v1.1.7, getTtsModelChain) — so a model that is missing
  // (404) or persistently overloaded (503) is skipped fast instead of
  // killing the scene's narration, and models Google retired for new
  // accounts are never attempted at all.
  if (ttsAi) {
    const ttsClient = ttsAi;
    const models = await getTtsModelChain();
    for (const modelName of models) {
      try {
        const spokenText =
          modelName === 'gemini-3.8-flash-tts' && toneDir.tagPrefix
            ? `${toneDir.tagPrefix}${params.text}`
            : params.text;

        const base64Audio = await withGeminiRetry(
          `gemini tts (${modelName})`,
          async () => {
            const resp = await ttsClient.models.generateContent({
              model: modelName,
              contents: [
                {
                  role: 'user',
                  parts: [
                    {
                      text: spokenText,
                      speechMetadata: {
                        style: `${baseStyle} Tone: ${toneDir.style}. Speak strictly in Egyptian Arabic dialect.`,
                      },
                    },
                  ],
                },
              ],
              config: {
                responseModalities: ['AUDIO'],
                speechConfig: {
                  voiceConfig: {
                    prebuiltVoiceConfig: { voiceName: prebuiltVoice },
                  },
                },
              },
            });

            const audio =
              resp.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
            if (!audio) {
              throw new Error('Gemini TTS response contained no audio data');
            }
            return audio;
          },
          // v1.2.0: cap the quota Retry-After per model (~10s) — a
          // quota-dead TTS model must not stall the render for 60s;
          // chain hygiene cools it down instead.
          { maxAttempts: 2, maxRetryAfterMs: 10_000 },
        );

        noteGeminiModelSuccess(modelName, 'tts');
        fs.writeFileSync(rawTempWav, Buffer.from(base64Audio, 'base64'));
        await applyPitchAndNormalize(rawTempWav);
        const dur = await probeMediaDurationSec(params.outputWavPath);
        return { durationSec: dur, provider: modelName };
      } catch (err) {
        noteGeminiModelFailure(modelName, err);
        // Auto-fallback to next TTS model/provider — but log the reason.
        if (
          err instanceof Error &&
          err.message.includes('no audio data')
        ) {
          lastErrorReason = 'Gemini TTS رد من غير صوت';
          console.error(
            `[provider-error] gemini tts (${modelName}): response contained no audio data`,
          );
        } else {
          const info = logProviderError(`gemini tts (${modelName})`, err);
          lastErrorReason = `Gemini: ${upstreamReasonShort(info)}`;
        }
      }
    }
  }

  // Attempt 3: Optional ElevenLabs Free Tier API (if configured in .env)
  const elevenKey = process.env.ELEVENLABS_API_KEY?.trim();
  if (elevenKey) {
    try {
      const voiceRes = await fetch(
        'https://api.elevenlabs.io/v1/text-to-speech/21m00Tcm4TlvDq8ikWAM',
        {
          method: 'POST',
          headers: {
            'xi-api-key': elevenKey,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            text: params.text,
            model_id: 'eleven_multilingual_v2',
          }),
        },
      );
      if (voiceRes.ok) {
        const mp3Buf = Buffer.from(await voiceRes.arrayBuffer());
        const tempMp3 = `${params.outputWavPath}.mp3`;
        fs.writeFileSync(tempMp3, mp3Buf);
        await applyPitchAndNormalize(tempMp3);
        const dur = await probeMediaDurationSec(params.outputWavPath);
        return { durationSec: dur, provider: 'elevenlabs-fallback' };
      }
      const errBody = await voiceRes.text().catch(() => '');
      const info = logProviderError(
        'elevenlabs tts',
        new Error(`HTTP ${voiceRes.status}${errBody ? `: ${errBody}` : ''}`),
      );
      lastErrorReason = `ElevenLabs: ${upstreamReasonShort({ ...info, status: voiceRes.status })}`;
    } catch (err) {
      // Continue to local WAV synthesizer fallback — reason logged.
      const info = logProviderError('elevenlabs tts', err);
      lastErrorReason = `ElevenLabs: ${upstreamReasonShort(info)}`;
    }
  }

  // Attempt 4: Local expressive formant-modulated speech cadence WAV fallback (100% reliable)
  const wordCount = Math.max(4, params.text.split(/\s+/).length);
  const fallbackDur = Math.min(11, Math.max(5, Number((wordCount * 0.42).toFixed(2))));
  const baseHz = Math.round(135 * combinedPitch);
  await execFileAsync('ffmpeg', [
    '-y',
    '-f',
    'lavfi',
    '-i',
    `sine=frequency=${baseHz}:duration=${fallbackDur},tremolo=f=4.5:d=0.65`,
    '-af',
    'volume=0.22,lowpass=f=900,highpass=f=120',
    '-ac',
    '1',
    '-ar',
    '24000',
    params.outputWavPath,
  ]);
  return { durationSec: fallbackDur, provider: 'local-cadence-fallback', lastErrorReason };
}

export async function generateBRollVisualImage(params: {
  prompt: string;
  genre: string;
  aspectRatio: '9:16' | '16:9' | '1:1';
  outputImagePath: string;
}): Promise<{ provider: string }> {
  const dims =
    params.aspectRatio === '9:16'
      ? { w: 720, h: 1280 }
      : params.aspectRatio === '1:1'
        ? { w: 720, h: 720 }
        : { w: 1280, h: 720 };

  let englishPrompt = params.prompt;
  if (ai) {
    const client = ai;
    try {
      const tr = await generateWithTextModelChain(
        'gemini b-roll prompt translation',
        (model) =>
          client.models.generateContent({
            model,
            contents: `Translate this Arabic cinematic scene visual prompt into a vivid 15-word English photography prompt (genre: ${params.genre}), photorealistic dramatic lighting, no text in image: "${params.prompt}"`,
            config: { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } },
          }),
      );
      if (tr.text?.trim()) {
        englishPrompt = tr.text.trim();
      }
    } catch (err) {
      // Keep original prompt — failure logged for diagnosis.
      logProviderError('gemini b-roll prompt translation', err);
    }
  }

  // Attempt 1: Optional HuggingFace Free Inference API
  const hfToken = process.env.HF_TOKEN?.trim();
  if (hfToken) {
    try {
      const hfRes = await fetch(
        'https://router.huggingface.co/hf-inference/models/black-forest-labs/FLUX.1-schnell',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${hfToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ inputs: englishPrompt }),
          signal: AbortSignal.timeout(15000),
        },
      );
      if (hfRes.ok) {
        const buf = Buffer.from(await hfRes.arrayBuffer());
        if (buf.length > 2000) {
          fs.writeFileSync(params.outputImagePath, buf);
          return { provider: 'huggingface-free-flux' };
        }
      } else {
        const errBody = await hfRes.text().catch(() => '');
        logProviderError(
          'huggingface flux image generation',
          new Error(`HTTP ${hfRes.status}${errBody ? `: ${errBody}` : ''}`),
        );
      }
    } catch (err) {
      // Fallback to Pollinations — failure logged for diagnosis.
      logProviderError('huggingface flux image generation', err);
    }
  }

  // Attempt 2: Pollinations Free Tier Image Generation (retry 3 times with distinct seeds)
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const seed = Math.floor(Math.random() * 1_000_000_000) + attempt * 9973;
      const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(
        englishPrompt,
      )}?width=${dims.w}&height=${dims.h}&seed=${seed}&nologo=true&enhance=true`;
      const res = await fetch(url, { signal: AbortSignal.timeout(16000) });
      if (res.ok) {
        const contentType = res.headers.get('content-type') || '';
        const buf = Buffer.from(await res.arrayBuffer());
        if (contentType.includes('image') && buf.length > 3000) {
          fs.writeFileSync(params.outputImagePath, buf);
          return { provider: `pollinations-free-seed-${seed}` };
        }
      } else if (attempt === 3) {
        logProviderError(
          'pollinations image generation',
          new Error(`HTTP ${res.status}`),
        );
      }
    } catch (err) {
      // Retry next seed before falling back; log the final failure.
      if (attempt === 3) logProviderError('pollinations image generation', err);
    }
  }

  // Attempt 3: Guaranteed Local Atmospheric Cinematic Visual Generator (SVG -> PNG via FFmpeg)
  const palette =
    params.genre === 'رعب'
      ? { bg1: '#07040e', bg2: '#2e0938', glow: '#9333ea', accent: '#ef4444' }
      : params.genre === 'كوميدي'
        ? { bg1: '#140c24', bg2: '#3b1c63', glow: '#eab308', accent: '#a855f7' }
        : { bg1: '#090714', bg2: '#1f153a', glow: '#a855f7', accent: '#f59e0b' };

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${dims.w}" height="${dims.h}" viewBox="0 0 ${dims.w} ${dims.h}">
    <defs>
      <radialGradient id="g1" cx="50%" cy="38%" r="65%">
        <stop offset="0%" stop-color="${palette.glow}" stop-opacity="0.55"/>
        <stop offset="55%" stop-color="${palette.bg2}" stop-opacity="0.92"/>
        <stop offset="100%" stop-color="${palette.bg1}" stop-opacity="1"/>
      </radialGradient>
      <linearGradient id="g2" x1="0%" y1="100%" x2="100%" y2="0%">
        <stop offset="0%" stop-color="${palette.bg1}" stop-opacity="0.95"/>
        <stop offset="50%" stop-color="${palette.accent}" stop-opacity="0.22"/>
        <stop offset="100%" stop-color="${palette.glow}" stop-opacity="0.35"/>
      </linearGradient>
    </defs>
    <rect width="100%" height="100%" fill="url(#g1)"/>
    <circle cx="${Math.round(dims.w * 0.72)}" cy="${Math.round(dims.h * 0.24)}" r="${Math.round(dims.w * 0.16)}" fill="${palette.accent}" opacity="0.22"/>
    <path d="M0 ${Math.round(dims.h * 0.68)} Q ${Math.round(dims.w * 0.3)} ${Math.round(dims.h * 0.56)} ${Math.round(dims.w * 0.62)} ${Math.round(dims.h * 0.69)} T ${dims.w} ${Math.round(dims.h * 0.63)} L ${dims.w} ${dims.h} L 0 ${dims.h} Z" fill="url(#g2)"/>
    <path d="M0 ${Math.round(dims.h * 0.78)} Q ${Math.round(dims.w * 0.45)} ${Math.round(dims.h * 0.72)} ${dims.w} ${Math.round(dims.h * 0.82)} L ${dims.w} ${dims.h} L 0 ${dims.h} Z" fill="#050408" opacity="0.88"/>
  </svg>`;

  const svgPath = `${params.outputImagePath}.svg`;
  fs.writeFileSync(svgPath, svg, 'utf8');
  await execFileAsync('ffmpeg', ['-y', '-i', svgPath, params.outputImagePath]);
  if (fs.existsSync(svgPath)) fs.unlinkSync(svgPath);
  return { provider: 'local-cinematic-painter' };
}

export async function probeMediaDurationSec(filePath: string): Promise<number> {
  try {
    const { stdout } = await execFileAsync('ffprobe', [
      '-v',
      'error',
      '-show_entries',
      'format=duration',
      '-of',
      'default=noprint_wrappers=1:nokey=1',
      filePath,
    ]);
    const val = parseFloat(stdout.trim());
    return Number.isFinite(val) && val > 0.2 ? val : 6.0;
  } catch {
    return 6.0;
  }
}
