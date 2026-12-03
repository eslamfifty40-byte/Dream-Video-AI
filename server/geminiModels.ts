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
import { describeProviderError, logProviderError } from './providerErrors.ts';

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

/**
 * Retired models (v1.2.3 cleanup). ListModels still LISTS these for a
 * newly issued key, but generateContent answers 404 "no longer
 * available to new users" for every one of them (seen live 2026-12-03,
 * including in the aux chains — e.g. B-Roll prompt translation walking
 * into gemini-2.5-flash-lite / gemini-2.5-flash and burning attempts).
 * They are filtered out of every discovered chain so chains are built
 * from discovered models plus only the known-good successors
 * (gemini-3.8-flash, gemini-3.5-flash-lite, gemini-4-hydrogen and the
 * 3.8 TTS class). The static fallbacks above never contained them.
 */
export const GEMINI_RETIRED_MODELS: ReadonlySet<string> = new Set([
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-2.0-flash',
  'gemini-3-flash-preview',
  'gemini-2.5-flash-preview-tts',
  'gemini-2.5-pro-preview-tts',
]);

/** True when Google has retired this model for new users (404 at call time). */
export function isRetiredGeminiModel(name: string): boolean {
  return GEMINI_RETIRED_MODELS.has(name.toLowerCase());
}

/** Drop retired models from a discovered name list, logging what was cut. */
function dropRetiredModels(names: string[], kind: 'text' | 'tts'): string[] {
  const kept = names.filter((n) => !isRetiredGeminiModel(n));
  const dropped = names.filter((n) => isRetiredGeminiModel(n));
  if (dropped.length > 0) {
    console.log(
      `[gemini] retired-model cleanup (${kind}): excluding ${dropped.join(', ')}`,
    );
  }
  return kept;
}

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

/**
 * Chain hygiene (v1.2.0) — learned from the 2026-12-03 live log: the
 * chain walk spent minutes re-trying models that had JUST answered
 * 429 RESOURCE_EXHAUSTED (free-tier quota dead, 60s Retry-After) or a
 * terminal 503, and it wandered into preview/omni/experimental models
 * whose quotas die first. So the chains built below are post-processed:
 *
 *  - COOLDOWN: a model whose attempt sequence ended in 429-quota or a
 *    terminal 503 is skipped for ~30 minutes (in-memory, per process).
 *    Callers report outcomes via noteGeminiModelFailure/Success.
 *  - STICKY SUCCESS: the most recently successful model goes first —
 *    it is the one proven to answer for this key right now.
 *  - TAINTED NAMES: preview / omni / experimental / "-latest" alias
 *    models are excluded from the discovered extras (they are the
 *    first to lose free-tier quota) unless nothing else remains.
 * If hygiene would empty the chain entirely (everything cooled), the
 * full chain is kept as a last resort — trying beats refusing.
 */
const MODEL_COOLDOWN_MS = 30 * 60 * 1000;
const modelCooldownUntil = new Map<string, number>();
let lastSuccessfulTextModel: string | null = null;
let lastSuccessfulTtsModel: string | null = null;

/** Report a model's terminal failure; 429-quota and 503 cool it down. */
export function noteGeminiModelFailure(model: string, err: unknown): void {
  const info = describeProviderError(err);
  if (
    info.status === 429 ||
    info.code === 'RESOURCE_EXHAUSTED' ||
    info.status === 503 ||
    info.code === 'UNAVAILABLE'
  ) {
    modelCooldownUntil.set(model, Date.now() + MODEL_COOLDOWN_MS);
    console.log(
      `[gemini] chain hygiene: model ${model} cooled down for 30 min (${info.code}${info.status ? ` HTTP ${info.status}` : ''})`,
    );
  }
}

/** Report a model's success; it becomes the sticky first choice. */
export function noteGeminiModelSuccess(
  model: string,
  kind: 'text' | 'tts',
): void {
  modelCooldownUntil.delete(model);
  if (kind === 'text') lastSuccessfulTextModel = model;
  else lastSuccessfulTtsModel = model;
}

/** Preview/omni/experimental/alias names — first to lose free quota. */
export function isTaintedModelName(name: string): boolean {
  const n = name.toLowerCase();
  return (
    n.includes('preview') ||
    n.includes('omni') ||
    n.includes('experimental') ||
    n.includes('-exp') ||
    n.includes('latest')
  );
}

function applyChainHygiene(chain: string[], kind: 'text' | 'tts'): string[] {
  if (chain.length <= 1) return chain;
  const sticky = kind === 'text' ? lastSuccessfulTextModel : lastSuccessfulTtsModel;
  let ordered = chain;
  if (sticky && chain.includes(sticky)) {
    ordered = [sticky, ...chain.filter((m) => m !== sticky)];
  }
  const now = Date.now();
  const active = ordered.filter((m) => (modelCooldownUntil.get(m) ?? 0) <= now);
  if (active.length === 0) {
    console.log(
      '[gemini] chain hygiene: every model is in cooldown — keeping the full chain as a last resort',
    );
    return ordered;
  }
  const skipped = ordered.filter((m) => (modelCooldownUntil.get(m) ?? 0) > now);
  if (skipped.length > 0) {
    console.log(
      `[gemini] chain hygiene: skipping cooled-down model(s): ${skipped.join(', ')}`,
    );
  }
  return active;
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
  if (!models) {
    return applyChainHygiene([...GEMINI_TEXT_MODEL_STATIC_FALLBACK], 'text');
  }

  const available = dropRetiredModels(
    models.filter(supportsGenerateContent).map((m) => m.name),
    'text',
  );
  const chain: string[] = [];
  for (const pref of GEMINI_TEXT_MODEL_PREFERENCE) {
    if (available.includes(pref) && !chain.includes(pref)) chain.push(pref);
  }
  const extras = available
    .filter((n) => isFlashTextModel(n) && !chain.includes(n))
    .sort()
    .reverse();
  // v1.2.0: preview/omni/experimental/"-latest" extras are excluded —
  // their free-tier quotas died first in the live log. They are only
  // used when literally nothing else remains for this key.
  chain.push(...extras.filter((n) => !isTaintedModelName(n)));
  if (chain.length === 0) {
    chain.push(...extras.filter(isTaintedModelName));
  }

  if (chain.length === 0) {
    return applyChainHygiene([...GEMINI_TEXT_MODEL_STATIC_FALLBACK], 'text');
  }
  const finalChain = applyChainHygiene(chain, 'text');
  console.log(`[gemini] text model chain: ${finalChain.join(' → ')}`);
  return finalChain;
}

/**
 * TTS attempt chain for the saved key: models ListModels actually
 * returned whose names contain "tts", preferred 3.8-flash-tts class
 * first. Falls back to the static chain (retired 2.5 preview TTS
 * models dropped) when discovery is impossible.
 */
export async function getTtsModelChain(): Promise<string[]> {
  const models = await getAvailableModels();
  if (!models) {
    return applyChainHygiene([...GEMINI_TTS_MODEL_STATIC_FALLBACK], 'tts');
  }

  const available = dropRetiredModels(
    models
      .filter(supportsGenerateContent)
      .map((m) => m.name)
      .filter((n) => n.toLowerCase().includes('tts')),
    'tts',
  );
  const chain: string[] = [];
  for (const pref of GEMINI_TTS_MODEL_PREFERENCE) {
    if (available.includes(pref) && !chain.includes(pref)) chain.push(pref);
  }
  const extras = available
    .filter((n) => !chain.includes(n))
    .sort()
    .reverse();
  // Same v1.2.0 taint rule as the text chain.
  chain.push(...extras.filter((n) => !isTaintedModelName(n)));
  if (chain.length === 0) {
    chain.push(...extras.filter(isTaintedModelName));
  }

  if (chain.length === 0) {
    return applyChainHygiene([...GEMINI_TTS_MODEL_STATIC_FALLBACK], 'tts');
  }
  const finalChain = applyChainHygiene(chain, 'tts');
  console.log(`[gemini] tts model chain: ${finalChain.join(' → ')}`);
  return finalChain;
}
