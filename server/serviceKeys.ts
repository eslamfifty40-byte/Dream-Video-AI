import fs from 'node:fs';
import path from 'node:path';
import { resetGeminiClients } from './aiEngine.ts';
import { decryptText, encryptText } from './crypto.ts';

/**
 * Runtime service-keys vault.
 *
 * Lets the owner paste third-party API keys into the running app's admin
 * panel exactly once. Keys are stored ENCRYPTED at rest (AES-256-GCM via
 * server/crypto.ts, keyed by ENCRYPTION_KEY / JWT_SECRET on the host),
 * applied live to process.env, and are NEVER returned by any API — the
 * status endpoint exposes booleans only.
 */

export const SERVICE_KEY_NAMES = [
  'GEMINI_API_KEY',
  'HF_TOKEN',
  'ELEVENLABS_API_KEY',
  'REPLICATE_API_TOKEN',
  'WAV2LIP_API_URL',
  // v1.2.16: base URL of an XTTS-v2 Gradio Space — the free route for
  // real voice cloning («صوتي المستنسخ») when ElevenLabs is absent.
  'XTTS_API_URL',
  // v1.2.17: base URL of an image-to-video Gradio Space (Wan I2V class)
  // driving «وضع التمثيل الكامل» — the narrator ACTS (gestures,
  // expressions, body movement) instead of lip-sync only.
  'ACTING_API_URL',
] as const;

export type ServiceKeyName = (typeof SERVICE_KEY_NAMES)[number];

const ALLOWLIST = new Set<string>(SERVICE_KEY_NAMES);

export function isServiceKeyName(name: unknown): name is ServiceKeyName {
  return typeof name === 'string' && ALLOWLIST.has(name);
}

function keysFilePath(): string {
  const fromEnv = process.env.DVA_KEYS_FILE?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  return path.resolve(process.cwd(), 'data', 'service-keys.json');
}

/** The resolved vault file path (diagnostics only — never key material). */
export function serviceKeysFilePath(): string {
  return keysFilePath();
}

/** Map of allowlisted name -> ENCRYPTED value (base64), as stored on disk. */
type StoredKeys = Partial<Record<ServiceKeyName, string>>;

let stored: StoredKeys = {};
let loaded = false;

function readStore(): StoredKeys {
  try {
    const raw = fs.readFileSync(keysFilePath(), 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: StoredKeys = {};
    for (const name of SERVICE_KEY_NAMES) {
      const value = parsed?.[name];
      if (typeof value === 'string' && value.length > 0) {
        out[name] = value;
      }
    }
    return out;
  } catch {
    // Missing or unreadable file: start empty, never crash startup.
    return {};
  }
}

function writeStore(): void {
  const file = keysFilePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(stored, null, 2), {
    encoding: 'utf8',
    mode: 0o600,
  });
  fs.renameSync(tmp, file);
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // Best effort on filesystems without POSIX modes.
  }
}

function ensureLoaded(): void {
  if (!loaded) {
    stored = readStore();
    loaded = true;
  }
}

/**
 * Load persisted keys at startup and inject them into process.env.
 * A real environment variable always wins — the vault only fills gaps.
 */
export function initServiceKeys(): void {
  stored = readStore();
  loaded = true;
  for (const name of SERVICE_KEY_NAMES) {
    const encrypted = stored[name];
    if (!encrypted) continue;
    if (process.env[name]?.trim()) continue; // real env wins
    try {
      const plain = decryptText(encrypted);
      if (plain) process.env[name] = plain;
    } catch {
      // Undecryptable entry (e.g. ENCRYPTION_KEY rotated): skip it rather
      // than crash; the owner can re-enter the key from the admin panel.
    }
  }
  // aiEngine builds its Gemini clients at import time — rebuild them now
  // in case GEMINI_API_KEY just arrived from the vault file.
  resetGeminiClients();
}

/**
 * Save (or, with an empty value, clear) one allowlisted key: persisted
 * encrypted, applied to process.env immediately, and the Gemini client
 * is rebuilt when GEMINI_API_KEY changes.
 */
export function setServiceKey(name: string, value: string): void {
  if (!isServiceKeyName(name)) {
    throw new Error(`Unsupported service key: ${name}`);
  }
  ensureLoaded();
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) {
    delete stored[name];
    delete process.env[name];
  } else {
    stored[name] = encryptText(trimmed);
    process.env[name] = trimmed;
  }
  writeStore();
  if (name === 'GEMINI_API_KEY') {
    resetGeminiClients();
  }
}

/** Booleans only — never values, prefixes, or fragments. */
export function serviceKeyStatus(): Record<ServiceKeyName, boolean> {
  ensureLoaded();
  const status = {} as Record<ServiceKeyName, boolean>;
  for (const name of SERVICE_KEY_NAMES) {
    status[name] = Boolean(process.env[name]?.trim()) || Boolean(stored[name]);
  }
  return status;
}
