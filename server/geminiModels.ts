/**
 * Dynamic Gemini model discovery (v1.1.7).
 *
 * Why this exists: the v1.1.6 static fallback chain died on the owner's
 * NEWLY ISSUED key — the live server log showed Google answering, in
 * sequence:
 *   gemini-4-hydrogen       → 503 UNAVAILABLE (high demand, temporary)
 *   gemini-3-flash-preview  → 404 (not on API version v1 — lives on v1beta)
 *   gemini-2.5-flash        → 404 "no longer available to new users.
 *                             Please update your code to use
 *                             models/gemini-3.5-flash-lite"
 *   gemini-2.0-flash        → 404 "no longer available. Please update
 *                             your code to use models/gemini-3.8-flash"
 * A static list of model names rots every time Google retires a model
 * for new accounts. The permanent fix: ASK Google. Before generating,
 * the server calls ListModels on v1beta (the same API version the
 * working key-validation call uses) with the saved key, keeps the
 * models that support generateContent, and builds the attempt chain
 * from what the owner's account can ACTUALLY use — preferred models
 * first, then any other available flash-class model.
 *
 * The discovered list is cached for 10 minutes (keyed by a hash of the
 * API key, so saving a different key naturally re-discovers) to avoid
 * a ListModels call per scene. If ListModels itself fails, the static
 * fallback chains below are used — they contain only the successor
 * models Google itself named in its 404 messages.
 */
import crypto from 'node:crypto';
import { logProviderError } from './providerErrors.ts';

const LIST_MODELS_URL =
  'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000';
const CACHE_TTL_MS = 10 * 60 * 1000;
const FETCH_TIMEOUT_MS = 15_000;

/**
 * Preferred text-generation models, in order. The first two are the
 * successors Google's own 404 messages pointed at for new users; the
 * codebase's original primary comes third (it exists, just sometimes
 * overloaded).
 */
export const GEMINI_TEXT_MODEL_PREFERENCE: readonly string[] = [
  'gemini-3.8-flash',
  'gemini-3.5-flash-lite',
  'gemini-4-hydrogen',
];

/** Static text chain used only when ListModels itself cannot be reached. */
export const GEMINI_TEXT_MODEL_STATIC_FALLBACK: readonly string[] = [
  'gemini-3.8-flash',
  'gemini-3.5-flash-lite',
  'gemini-4-hydrogen',
];

/**
 * Static TTS chain used only when ListModels cannot be reached. The
 * retired-for-new-users 2.5 preview TTS models from v1.1.6 are dropped:
 * a newly issued key gets a 404 for them, exactly like the text models.
 */
export const GEMINI_TTS_MODEL_STATIC_FALLBACK: readonly string[] = [
  'gemini-3.8-flash-tts',
  'gemini-3.8-flash-lite-tts',
];

/** Preferred TTS models, in order (existing 3.8-flash-tts class first). */
const GEMINI_TTS_MODEL_PREFERENCE: readonly string[] = [
  'gemini-3.8-flash-tts',
  'gemini-3.8-flash-lite-tts',
];

interface DiscoveredModel {
  /** Bare model id, e.g. "gemini-3.8-flash" (the "models/" prefix stripped). */
  name: string;
  /** Supported generation methods, e.g. ["generateContent", "countTokens"]. */
  methods: string[];
}

interface ModelCache {
  keyHash: string;
  fetchedAt: number;
  models: DiscoveredModel[];
}

let modelCache: ModelCache | null = null;

async function fetchAvailableModels(
  apiKey: string,
): Promise<DiscoveredModel[] | null> {
  try {
    const res = await fetch(LIST_MODELS_URL, {
      method: 'GET',
      headers: { 'x-goog-api-key': apiKey },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      logProviderError(
        'gemini list-models (model discovery)',
        new Error(`HTTP ${res.status}${body ? `: ${body}` : ''}`),
      );
      return null;
    }
    const json = (await res.json()) as {
      models?: Array<{
        name?: unknown;
        supportedGenerationMethods?: unknown;
        supportedActions?: unknown;
      }>;
    };
    const models: DiscoveredModel[] = [];
    for (const m of json.models ?? []) {
      if (typeof m.name !== 'string' || !m.name) continue;
      const rawMethods = Array.isArray(m.supportedGenerationMethods)
        ? m.supportedGenerationMethods
        : Array.isArray(m.supportedActions)
          ? m.supportedActions
          : [];
      models.push({
        name: m.name.replace(/^models\//, ''),
        methods: rawMethods.filter(
          (x): x is string => typeof x === 'string',
        ),
      });
    }
    return models;
  } catch (err) {
    logProviderError('gemini list-models (model discovery)', err);
    return null;
  }
}

/**
 * The models Google says the saved key can use, or null when discovery
 * is impossible (no key / ListModels failed). Cached ~10 min per key;
 * a stale cache for the SAME key is served when a refresh fails.
 */
async function getAvailableModels(): Promise<DiscoveredModel[] | null> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) return null;
  const keyHash = crypto
    .createHash('sha256')
    .update(apiKey)
    .digest('hex')
    .slice(0, 16);

  if (
    modelCache &&
    modelCache.keyHash === keyHash &&
    Date.now() - modelCache.fetchedAt < CACHE_TTL_MS
  ) {
    return modelCache.models;
  }

  const models = await fetchAvailableModels(apiKey);
  if (models) {
    modelCache = { keyHash, fetchedAt: Date.now(), models };
    console.log(
      `[gemini] model discovery: ${models.length} models available to the saved key`,
    );
    return models;
  }
  // Refresh failed — keep serving the stale list for this same key.
  if (modelCache && modelCache.keyHash === keyHash) {
    return modelCache.models;
  }
  return null;
}

function supportsGenerateContent(m: DiscoveredModel): boolean {
  // An empty method list means the API did not say — do not exclude.
  return m.methods.length === 0 || m.methods.includes('generateContent');
}

/** Flash-class TEXT models only — no TTS/image/live/audio specialists. */
function isFlashTextModel(name: string): boolean {
  const n = name.toLowerCase();
  if (!n.includes('flash')) return false;
  if (
    n.includes('tts') ||
    n.includes('image') ||
    n.includes('live') ||
    n.includes('audio') ||
    n.includes('embedding') ||
    n.includes('transcribe') ||
    n.includes('robotics') ||
    n.includes('computer-use') ||
    n.includes('deep-research')
  ) {
    return false;
  }
  return true;
}

/**
 * Text-generation attempt chain for the saved key:
 * preferred models that actually exist for this account first, then
 * any other available flash-class model (newest names first). Falls
 * back to the static successor chain when discovery is impossible.
 */
export async function getTextModelChain(): Promise<string[]> {
  const models = await getAvailableModels();
  if (!models) return [...GEMINI_TEXT_MODEL_STATIC_FALLBACK];

  const available = models
    .filter(supportsGenerateContent)
    .map((m) => m.name);
  const chain: string[] = [];
  for (const pref of GEMINI_TEXT_MODEL_PREFERENCE) {
    if (available.includes(pref) && !chain.includes(pref)) chain.push(pref);
  }
  const extras = available
    .filter((n) => isFlashTextModel(n) && !chain.includes(n))
    .sort()
    .reverse();
  chain.push(...extras);

  if (chain.length === 0) return [...GEMINI_TEXT_MODEL_STATIC_FALLBACK];
  console.log(`[gemini] text model chain: ${chain.join(' → ')}`);
  return chain;
}

/**
 * TTS attempt chain for the saved key: models ListModels actually
 * returned whose names contain "tts", preferred 3.8-flash-tts class
 * first. Falls back to the static chain (retired 2.5 preview TTS
 * models dropped) when discovery is impossible.
 */
export async function getTtsModelChain(): Promise<string[]> {
  const models = await getAvailableModels();
  if (!models) return [...GEMINI_TTS_MODEL_STATIC_FALLBACK];

  const available = models
    .filter(supportsGenerateContent)
    .map((m) => m.name)
    .filter((n) => n.toLowerCase().includes('tts'));
  const chain: string[] = [];
  for (const pref of GEMINI_TTS_MODEL_PREFERENCE) {
    if (available.includes(pref) && !chain.includes(pref)) chain.push(pref);
  }
  const extras = available
    .filter((n) => !chain.includes(n))
    .sort()
    .reverse();
  chain.push(...extras);

  if (chain.length === 0) return [...GEMINI_TTS_MODEL_STATIC_FALLBACK];
  console.log(`[gemini] tts model chain: ${chain.join(' → ')}`);
  return chain;
}
