import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const DATA_DIR = path.resolve(process.cwd(), 'data');
export const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
export const VOICES_DIR = path.join(DATA_DIR, 'voices');
export const RENDERS_DIR = path.join(DATA_DIR, 'renders');
// v1.2.16: per-project narration segment WAVs split from the owner's own
// full-length recording («تسجيلي أنا»). Derived data — the original
// recording itself stays encrypted in UPLOADS_DIR.
export const NARRATIONS_DIR = path.join(DATA_DIR, 'narrations');

for (const dir of [DATA_DIR, UPLOADS_DIR, VOICES_DIR, RENDERS_DIR, NARRATIONS_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

export function assertPathInside(baseDir: string, targetPath: string): string {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  if (!resolvedTarget.startsWith(resolvedBase + path.sep)) {
    throw new Error('Access outside allowed directory is denied');
  }
  return resolvedTarget;
}

const DB_PATH = path.join(DATA_DIR, 'dream_video_ai.sqlite');
export const db = new DatabaseSync(DB_PATH);

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS activation_codes (
    id TEXT PRIMARY KEY,
    code_prefix TEXT NOT NULL,
    code_hash TEXT NOT NULL,
    code_encrypted TEXT,
    label TEXT NOT NULL,
    is_active INTEGER NOT NULL DEFAULT 1,
    expires_at TEXT,
    max_credits INTEGER NOT NULL DEFAULT 25,
    used_credits INTEGER NOT NULL DEFAULT 0,
    device_fingerprint_hash TEXT,
    device_label TEXT,
    failed_attempts INTEGER NOT NULL DEFAULT 0,
    locked_until TEXT,
    created_at TEXT NOT NULL,
    last_login_at TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_activation_prefix ON activation_codes(code_prefix);

  CREATE TABLE IF NOT EXISTS refresh_tokens (
    id TEXT PRIMARY KEY,
    subject_type TEXT NOT NULL,
    subject_id TEXT NOT NULL,
    token_hash TEXT NOT NULL,
    device_hash TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    revoked INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS login_audit_logs (
    id TEXT PRIMARY KEY,
    event_type TEXT NOT NULL,
    code_prefix TEXT,
    label TEXT,
    ip_address TEXT,
    device_info TEXT,
    status TEXT NOT NULL,
    reason TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS custom_voices (
    id TEXT PRIMARY KEY,
    owner_code_id TEXT NOT NULL,
    name TEXT NOT NULL,
    category TEXT NOT NULL,
    encrypted_file_path TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    duration_sec REAL NOT NULL DEFAULT 10,
    voice_profile_json TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_custom_voices_owner ON custom_voices(owner_code_id);

  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    owner_code_id TEXT NOT NULL,
    title TEXT NOT NULL,
    genre TEXT NOT NULL,
    target_duration_min INTEGER NOT NULL DEFAULT 5,
    aspect_ratio TEXT NOT NULL DEFAULT '9:16',
    resolution TEXT NOT NULL DEFAULT '720p',
    captions_enabled INTEGER NOT NULL DEFAULT 1,
    music_enabled INTEGER NOT NULL DEFAULT 1,
    story_text TEXT NOT NULL DEFAULT '',
    narrator_image_path TEXT,
    face_lock_json TEXT,
    scenes_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'draft',
    progress INTEGER NOT NULL DEFAULT 0,
    current_stage TEXT NOT NULL DEFAULT 'مسودة',
    last_completed_scene_index INTEGER NOT NULL DEFAULT -1,
    output_video_path TEXT,
    error_message TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_projects_owner ON projects(owner_code_id);

  CREATE TABLE IF NOT EXISTS oauth_accounts (
    id TEXT PRIMARY KEY,
    owner_code_id TEXT NOT NULL,
    platform TEXT NOT NULL,
    account_name TEXT NOT NULL,
    encrypted_access_token TEXT NOT NULL,
    encrypted_refresh_token TEXT,
    expires_at TEXT,
    updated_at TEXT NOT NULL,
    UNIQUE(owner_code_id, platform)
  );

  CREATE TABLE IF NOT EXISTS scheduled_posts (
    id TEXT PRIMARY KEY,
    owner_code_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    platform TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    hashtags TEXT NOT NULL,
    scheduled_at TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'scheduled',
    published_url TEXT,
    error_message TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS notifications (
    id TEXT PRIMARY KEY,
    owner_code_id TEXT NOT NULL,
    title TEXT NOT NULL,
    message TEXT NOT NULL,
    type TEXT NOT NULL DEFAULT 'info',
    is_read INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_notifications_owner ON notifications(owner_code_id);
`);

// Migration (v1.2.10): store each activation code encrypted alongside its
// hash so the owner can SEE and COPY his codes again from the admin panel
// (he lost a code because the list only showed a masked prefix). Codes
// created before this migration stay hash-only (plain_code = null).
{
  const cols = db
    .prepare('PRAGMA table_info(activation_codes)')
    .all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === 'code_encrypted')) {
    db.exec('ALTER TABLE activation_codes ADD COLUMN code_encrypted TEXT');
  }
}

// Migration (v1.1.3): free-form video duration in exact seconds.
// The owner picks any length (minutes + seconds, 30s..30min), so projects
// carry target_duration_sec alongside the legacy whole-minutes column.
{
  const cols = db
    .prepare('PRAGMA table_info(projects)')
    .all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === 'target_duration_sec')) {
    db.exec('ALTER TABLE projects ADD COLUMN target_duration_sec INTEGER');
    db.exec(
      'UPDATE projects SET target_duration_sec = target_duration_min * 60 WHERE target_duration_sec IS NULL',
    );
  }
}

// Migration (v1.2.16): personal voices.
// (A) custom_voices gains REAL voice-cloning fields next to the existing
//     Gemini "profile" approximation: kind = 'profile' (legacy behaviour)
//     or 'clone' («صوتي المستنسخ» — ElevenLabs IVC / HF XTTS), the
//     provider that produced the clone, its cached external voice id
//     (so the clone is created ONCE), and an honest status + last error.
// (B) projects gains the owner's own full narration («تسجيلي أنا»):
//     the encrypted original upload path + the JSON map of the silence-
//     split segments per scene index.
{
  const voiceCols = db
    .prepare('PRAGMA table_info(custom_voices)')
    .all() as Array<{ name: string }>;
  const hasVoiceCol = (n: string) => voiceCols.some((c) => c.name === n);
  if (!hasVoiceCol('kind')) {
    db.exec("ALTER TABLE custom_voices ADD COLUMN kind TEXT NOT NULL DEFAULT 'profile'");
  }
  if (!hasVoiceCol('clone_provider')) {
    db.exec('ALTER TABLE custom_voices ADD COLUMN clone_provider TEXT');
  }
  if (!hasVoiceCol('clone_external_id')) {
    db.exec('ALTER TABLE custom_voices ADD COLUMN clone_external_id TEXT');
  }
  if (!hasVoiceCol('clone_status')) {
    db.exec("ALTER TABLE custom_voices ADD COLUMN clone_status TEXT NOT NULL DEFAULT 'none'");
  }
  if (!hasVoiceCol('clone_error')) {
    db.exec('ALTER TABLE custom_voices ADD COLUMN clone_error TEXT');
  }

  const projCols = db
    .prepare('PRAGMA table_info(projects)')
    .all() as Array<{ name: string }>;
  const hasProjCol = (n: string) => projCols.some((c) => c.name === n);
  if (!hasProjCol('narration_audio_path')) {
    db.exec('ALTER TABLE projects ADD COLUMN narration_audio_path TEXT');
  }
  if (!hasProjCol('narration_segments_json')) {
    db.exec('ALTER TABLE projects ADD COLUMN narration_segments_json TEXT');
  }
}

// Migration (v1.2.17): «وضع التمثيل الكامل» — per-project narrator
// animation mode. 'lipsync' = the classic photo + Wav2Lip/SadTalker
// chain (default, and the value every existing project keeps);
// 'acting' = image-to-video full acting performance (server/actingEngine.ts)
// with the lip-sync pass on top, falling back per-scene when needed.
{
  const cols = db
    .prepare('PRAGMA table_info(projects)')
    .all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === 'narrator_animation_mode')) {
    db.exec(
      "ALTER TABLE projects ADD COLUMN narrator_animation_mode TEXT NOT NULL DEFAULT 'lipsync'",
    );
  }
}

export function getAppSetting(key: string): string | null {
  const row = db
    .prepare('SELECT value FROM app_settings WHERE key = ?')
    .get(key) as { value: string } | undefined;
  return row ? row.value : null;
}

export function setAppSetting(key: string, value: string): void {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(key, value, now);
}

export function createNotification(
  ownerCodeId: string,
  title: string,
  message: string,
  type: 'success' | 'error' | 'info' = 'info',
): void {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO notifications (id, owner_code_id, title, message, type, is_read, created_at)
     VALUES (?, ?, ?, ?, ?, 0, ?)`,
  ).run(id, ownerCodeId, title, message, type, now);
}
