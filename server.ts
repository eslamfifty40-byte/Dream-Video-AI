import 'dotenv/config';
import express from 'express';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import multer from 'multer';
import { createServer as createViteServer } from 'vite';
import {
  analyzeFaceLockProfile,
  analyzeUploadedVoiceProfile,
  type GeneratedScene,
  generateBRollVisualImage,
  generateFullLengthScenes,
  synthesizeEgyptianSpeechWav,
  transcribeEgyptianArabic,
} from './server/aiEngine.ts';
import {
  authenticateMiddleware,
  type AuthenticatedRequest,
  authRateLimiter,
  claimInitialAdminPasscode,
  clearRefreshCookie,
  generateActivationCodeRecord,
  isAdminConfigured,
  loginAsAdmin,
  loginWithActivationCode,
  requireAdminMiddleware,
  rotateRefreshToken,
  setRefreshCookie,
  verifyCookieCsrf,
} from './server/auth.ts';
import { assertPathInside, db, RENDERS_DIR } from './server/db.ts';
import {
  initServiceKeys,
  isServiceKeyName,
  serviceKeyStatus,
  setServiceKey,
} from './server/serviceKeys.ts';
import {
  buildTikTokAuthUrl,
  buildYouTubeAuthUrl,
  exchangeTikTokCode,
  exchangeYouTubeCode,
  getOAuthCapabilities,
  publishVideoToPlatform,
  startBackgroundPublishScheduler,
  verifySignedOAuthState,
} from './server/publishing.ts';
import {
  enqueueProjectRender,
  loadDecryptedUpload,
  saveEncryptedUpload,
} from './server/videoPipeline.ts';
import {
  BUILTIN_VOICES,
  deleteCustomVoice,
  getCustomVoiceDecryptedAudio,
  listUserCustomVoices,
  renameCustomVoice,
  saveEncryptedCustomVoice,
  VOICE_TONES,
} from './server/voices.ts';

const PORT = Number(process.env.PORT || 3000);

// Load owner-entered service keys (admin-panel vault) BEFORE any route or
// AI call can run: fills process.env gaps from the encrypted store and
// rebuilds the Gemini clients if GEMINI_API_KEY came from the vault.
initServiceKeys();

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ extended: true, limit: '25mb' }));

const memoryUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 30 * 1024 * 1024 },
});

function parseCookieHeader(req: express.Request, name: string): string | null {
  const raw = req.headers.cookie;
  if (!raw) return null;
  for (const part of raw.split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k === name) {
      return decodeURIComponent(rest.join('='));
    }
  }
  return null;
}

// ======================= RUNTIME SELF-CHECK =======================
// ffmpeg is a hard dependency: the video pipeline spawns `ffmpeg` from
// PATH. Detect it once at startup and surface it in the log and on
// /api/health, so a missing binary is obvious immediately instead of
// surfacing later as a failed render ("Executable not found in $PATH").
function checkFfmpegAvailable(): boolean {
  try {
    const res = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' });
    return res.status === 0;
  } catch {
    return false;
  }
}
const FFMPEG_AVAILABLE = checkFfmpegAvailable();
if (FFMPEG_AVAILABLE) {
  console.log('[dva] ffmpeg detected on PATH — video pipeline ready.');
} else {
  console.error(
    '[dva] WARNING: ffmpeg NOT found on PATH — video rendering will fail. ' +
      'Install it with: sudo apt-get install -y ffmpeg',
  );
}

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, ffmpeg: FFMPEG_AVAILABLE });
});

// ======================= AUTH & ADMIN BOOTSTRAP =======================

app.get('/api/auth/status', (_req, res) => {
  const adminState = isAdminConfigured();
  res.json({
    adminConfigured: adminState.isConfigured,
    requiresFirstRunAdminClaim: !adminState.isConfigured,
  });
});

app.post('/api/auth/admin/claim', authRateLimiter, async (req, res) => {
  const { passcode } = req.body as { passcode?: string };
  if (!passcode || passcode.trim().length < 6) {
    res.status(400).json({ error: 'يجب أن يكون رمز الأدمن 6 أحرف على الأقل.' });
    return;
  }
  const claimed = await claimInitialAdminPasscode(passcode.trim());
  if (!claimed) {
    res.status(409).json({ error: 'تم إعداد رمز الأدمن مسبقاً.' });
    return;
  }
  res.json({ ok: true, message: 'تم حفظ رمز المالك بنجاح. يمكنك تسجيل الدخول الآن.' });
});

app.post('/api/auth/login', authRateLimiter, async (req, res) => {
  const { code, deviceFingerprint } = req.body as {
    code?: string;
    deviceFingerprint?: string;
  };
  if (!code || !deviceFingerprint) {
    res.status(400).json({ error: 'أدخل كود التفعيل للمتابعة.' });
    return;
  }

  const result = await loginWithActivationCode({
    rawCode: code,
    deviceFingerprint,
    deviceLabel: String(req.headers['user-agent'] || 'Unknown Device'),
    ipAddress: req.ip || 'unknown',
  });

  if (!result.ok) {
    res.status(result.statusCode).json({ error: result.error });
    return;
  }

  setRefreshCookie(res, result.refreshToken);
  res.json({
    role: 'user',
    accessToken: result.accessToken,
    user: result.user,
  });
});

app.post('/api/auth/admin/login', authRateLimiter, async (req, res) => {
  const { passcode, deviceFingerprint } = req.body as {
    passcode?: string;
    deviceFingerprint?: string;
  };
  if (!passcode) {
    res.status(400).json({ error: 'أدخل رمز المالك.' });
    return;
  }

  const result = await loginAsAdmin({
    passcode: passcode.trim(),
    deviceFingerprint: deviceFingerprint || 'admin-browser',
    deviceLabel: String(req.headers['user-agent'] || 'Admin Browser'),
    ipAddress: req.ip || 'unknown',
  });

  if (!result.ok) {
    res.status(result.statusCode).json({ error: result.error });
    return;
  }

  setRefreshCookie(res, result.refreshToken);
  res.json({
    role: 'admin',
    accessToken: result.accessToken,
  });
});

app.post('/api/auth/refresh', (req, res) => {
  if (!verifyCookieCsrf(req)) {
    res.status(403).json({ error: 'طلب غير مصرح به.' });
    return;
  }
  const rawRefresh = parseCookieHeader(req, 'dv_refresh');
  const { deviceFingerprint } = (req.body || {}) as { deviceFingerprint?: string };
  if (!rawRefresh || !deviceFingerprint) {
    res.status(401).json({ error: 'لا توجد جلسة نشطة.' });
    return;
  }

  const rotated = rotateRefreshToken(rawRefresh, deviceFingerprint);
  if (!rotated) {
    clearRefreshCookie(res);
    res.status(401).json({ error: 'انتهت الجلسة، سجل الدخول من جديد.' });
    return;
  }

  setRefreshCookie(res, rotated.refreshToken);
  res.json({
    role: rotated.role,
    accessToken: rotated.accessToken,
    user: rotated.user,
  });
});

app.post('/api/auth/logout', (req, res) => {
  clearRefreshCookie(res);
  res.json({ ok: true });
});

app.get('/api/me', authenticateMiddleware, (req: AuthenticatedRequest, res) => {
  const principal = req.principal!;
  if (principal.role === 'admin') {
    res.json({ role: 'admin', label: principal.label });
    return;
  }
  const row = db
    .prepare(
      'SELECT id, label, max_credits, used_credits, expires_at FROM activation_codes WHERE id = ?',
    )
    .get(principal.subjectId) as
    | {
        id: string;
        label: string;
        max_credits: number;
        used_credits: number;
        expires_at: string | null;
      }
    | undefined;
  if (!row) {
    res.status(404).json({ error: 'الحساب غير موجود.' });
    return;
  }
  res.json({
    role: 'user',
    user: {
      id: row.id,
      label: row.label,
      maxCredits: row.max_credits,
      usedCredits: row.used_credits,
      remainingCredits: Math.max(0, row.max_credits - row.used_credits),
      expiresAt: row.expires_at,
    },
  });
});

// ======================= ADMIN CONTROL PANEL =======================

app.get(
  '/api/admin/codes',
  authenticateMiddleware,
  requireAdminMiddleware,
  (_req, res) => {
    const codes = db
      .prepare(
        `SELECT id, code_prefix, label, is_active, expires_at, max_credits, used_credits,
                device_fingerprint_hash IS NOT NULL AS device_bound, device_label, failed_attempts, locked_until, created_at, last_login_at
         FROM activation_codes ORDER BY created_at DESC`,
      )
      .all();
    res.json({ codes });
  },
);

app.post(
  '/api/admin/codes',
  authenticateMiddleware,
  requireAdminMiddleware,
  async (req, res) => {
    const { label, expiryDays, maxCredits } = req.body as {
      label?: string;
      expiryDays?: number;
      maxCredits?: number;
    };
    if (!label || !label.trim()) {
      res.status(400).json({ error: 'اكتب اسم المستخدم أو الوصف الخاص بالكود.' });
      return;
    }
    const created = await generateActivationCodeRecord({
      label: label.trim(),
      expiryDays: Number(expiryDays ?? 30),
      maxCredits: Math.max(1, Number(maxCredits ?? 20)),
    });
    res.json({ code: created });
  },
);

app.patch(
  '/api/admin/codes/:id',
  authenticateMiddleware,
  requireAdminMiddleware,
  (req, res) => {
    const { id } = req.params;
    const { isActive, resetDevice, unlock, addCredits } = req.body as {
      isActive?: boolean;
      resetDevice?: boolean;
      unlock?: boolean;
      addCredits?: number;
    };

    if (typeof isActive === 'boolean') {
      db.prepare('UPDATE activation_codes SET is_active = ? WHERE id = ?').run(
        isActive ? 1 : 0,
        id,
      );
    }
    if (resetDevice) {
      db.prepare(
        'UPDATE activation_codes SET device_fingerprint_hash = NULL, device_label = NULL WHERE id = ?',
      ).run(id);
    }
    if (unlock) {
      db.prepare(
        'UPDATE activation_codes SET failed_attempts = 0, locked_until = NULL WHERE id = ?',
      ).run(id);
    }
    if (typeof addCredits === 'number' && addCredits > 0) {
      db.prepare(
        'UPDATE activation_codes SET max_credits = max_credits + ? WHERE id = ?',
      ).run(Math.round(addCredits), id);
    }
    res.json({ ok: true });
  },
);

app.delete(
  '/api/admin/codes/:id',
  authenticateMiddleware,
  requireAdminMiddleware,
  (req, res) => {
    db.prepare('DELETE FROM activation_codes WHERE id = ?').run(req.params.id);
    res.json({ ok: true });
  },
);

app.get(
  '/api/admin/logs',
  authenticateMiddleware,
  requireAdminMiddleware,
  (_req, res) => {
    const logs = db
      .prepare('SELECT * FROM login_audit_logs ORDER BY created_at DESC LIMIT 100')
      .all();
    res.json({ logs });
  },
);

// ======================= SERVICE KEYS VAULT (OWNER ONLY) =======================
// Keys are write-only from the UI: status returns booleans only, values are
// stored encrypted on the server and never sent back to any client.

app.get(
  '/api/admin/service-keys',
  authenticateMiddleware,
  requireAdminMiddleware,
  (_req, res) => {
    res.json({ keys: serviceKeyStatus() });
  },
);

app.post(
  '/api/admin/service-keys',
  authenticateMiddleware,
  requireAdminMiddleware,
  (req, res) => {
    const { name, value } = req.body as { name?: unknown; value?: unknown };
    if (!isServiceKeyName(name)) {
      res.status(400).json({ error: 'اسم مفتاح غير مدعوم.' });
      return;
    }
    if (typeof value !== 'string') {
      res.status(400).json({ error: 'قيمة المفتاح غير صالحة.' });
      return;
    }
    try {
      // Empty value clears the key; a non-empty value is saved encrypted
      // and applied live (Gemini client rebuilds automatically).
      setServiceKey(name, value);
    } catch {
      res.status(500).json({ error: 'تعذر حفظ المفتاح على الخادم.' });
      return;
    }
    res.json({ ok: true, keys: serviceKeyStatus() });
  },
);

// ======================= VOICES LIBRARY & VOICE CLONING =======================

app.get('/api/voices', authenticateMiddleware, (req: AuthenticatedRequest, res) => {
  const ownerCodeId = req.principal!.subjectId;
  const customVoices = listUserCustomVoices(ownerCodeId);
  res.json({
    builtinVoices: BUILTIN_VOICES,
    customVoices,
    tones: VOICE_TONES,
  });
});

app.post(
  '/api/voices/custom',
  authenticateMiddleware,
  memoryUpload.single('audio'),
  async (req: AuthenticatedRequest, res) => {
    try {
      const ownerCodeId = req.principal!.subjectId;
      const { name, category, durationSec } = req.body as {
        name?: string;
        category?: string;
        durationSec?: string;
      };
      if (!req.file) {
        res.status(400).json({ error: 'ارفع ملف صوتي أو سجّل صوتك من الميكروفون أولاً.' });
        return;
      }
      if (!name || !name.trim()) {
        res.status(400).json({ error: 'اكتب اسماً للصوت قبل الحفظ.' });
        return;
      }

      const safeCategory = ['رجل', 'ست', 'طفل', 'راوي', 'رعب'].includes(
        category || '',
      )
        ? category!
        : 'راوي';

      const voiceProfile = await analyzeUploadedVoiceProfile({
        audioBuffer: req.file.buffer,
        mimeType: req.file.mimetype,
        category: safeCategory,
      });

      const saved = saveEncryptedCustomVoice({
        ownerCodeId,
        name: name.trim(),
        category: safeCategory,
        rawBuffer: req.file.buffer,
        mimeType: req.file.mimetype || 'audio/wav',
        durationSec: Number(durationSec || 12),
        voiceProfile,
      });

      res.json({ voice: saved });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'تعذر حفظ الصوت المخصص.',
      });
    }
  },
);

app.get(
  '/api/voices/custom/:id/sample',
  authenticateMiddleware,
  (req: AuthenticatedRequest, res) => {
    const found = getCustomVoiceDecryptedAudio(
      String(req.params.id),
      req.principal!.subjectId,
    );
    if (!found) {
      res.status(404).json({ error: 'الصوت غير موجود أو غير مصرح بالوصول إليه.' });
      return;
    }
    res.setHeader('Content-Type', found.mimeType || 'audio/wav');
    res.send(found.buffer);
  },
);

app.patch(
  '/api/voices/custom/:id',
  authenticateMiddleware,
  (req: AuthenticatedRequest, res) => {
    const { name } = req.body as { name?: string };
    if (!name || !name.trim()) {
      res.status(400).json({ error: 'اكتب الاسم الجديد للصوت.' });
      return;
    }
    const ok = renameCustomVoice(
      String(req.params.id),
      req.principal!.subjectId,
      name,
    );
    if (!ok) {
      res.status(404).json({ error: 'الصوت غير موجود.' });
      return;
    }
    res.json({ ok: true });
  },
);

app.delete(
  '/api/voices/custom/:id',
  authenticateMiddleware,
  (req: AuthenticatedRequest, res) => {
    const ok = deleteCustomVoice(String(req.params.id), req.principal!.subjectId);
    if (!ok) {
      res.status(404).json({ error: 'الصوت غير موجود.' });
      return;
    }
    res.json({ ok: true });
  },
);

app.post(
  '/api/voices/preview',
  authenticateMiddleware,
  async (req: AuthenticatedRequest, res) => {
    try {
      const { voiceId, tone, text } = req.body as {
        voiceId?: string;
        tone?: string;
        text?: string;
      };
      const sampleText =
        text?.trim() ||
        'أهلاً بيك في استوديو دريم فيديو.. الحكاية اللي هتحكيها النهاردة هتعيشها صوت وصورة باللهجة المصرية.';
      const tempWav = path.join(
        RENDERS_DIR,
        `preview_${crypto.randomUUID()}.wav`,
      );
      const out = await synthesizeEgyptianSpeechWav({
        text: sampleText,
        voiceId: voiceId || 'tarek',
        tone: tone || 'هادي',
        ownerCodeId: req.principal!.subjectId,
        outputWavPath: tempWav,
      });
      const buf = fs.readFileSync(tempWav);
      fs.unlinkSync(tempWav);
      res.json({
        audioDataUrl: `data:audio/wav;base64,${buf.toString('base64')}`,
        provider: out.provider,
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'تعذر معاينة الصوت.',
      });
    }
  },
);

// ======================= AI HELPERS (DICTATION, FACE LOCK, SCRIPT, IMAGE) =======================

app.post(
  '/api/ai/transcribe',
  authenticateMiddleware,
  memoryUpload.single('audio'),
  async (req, res) => {
    try {
      if (!req.file) {
        res.status(400).json({ error: 'لم يتم استلام تسجيل صوتي.' });
        return;
      }
      const text = await transcribeEgyptianArabic(
        req.file.buffer,
        req.file.mimetype || 'audio/webm',
      );
      res.json({ text });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'تعذر تحويل الصوت لنص.',
      });
    }
  },
);

app.post(
  '/api/ai/generate-scenes',
  authenticateMiddleware,
  async (req, res) => {
    try {
      const { storyText, genre, targetDurationMin, defaultVoiceId } = req.body as {
        storyText?: string;
        genre?: string;
        targetDurationMin?: number;
        defaultVoiceId?: string;
      };
      if (!storyText || storyText.trim().length < 5) {
        res.status(400).json({ error: 'اكتب القصة أو سجلها بالصوت أولاً.' });
        return;
      }
      // Enforce minimum 5 minutes strictly: only 5, 7, or 10 minutes
      const allowedDurations = [5, 7, 10] as const;
      const durationMin = allowedDurations.includes(targetDurationMin as 5 | 7 | 10)
        ? (targetDurationMin as 5 | 7 | 10)
        : 5;

      const scenes = await generateFullLengthScenes({
        storyText: storyText.trim(),
        genre: genre || 'دراما',
        targetDurationMin: durationMin,
        defaultVoiceId: defaultVoiceId || 'tarek',
      });
      res.json({ scenes, targetDurationMin: durationMin });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'تعذر تجهيز المشاهد.',
      });
    }
  },
);

app.post(
  '/api/ai/generate-broll-image',
  authenticateMiddleware,
  async (req, res) => {
    try {
      const { prompt, genre, aspectRatio } = req.body as {
        prompt?: string;
        genre?: string;
        aspectRatio?: '9:16' | '16:9' | '1:1';
      };
      if (!prompt || !prompt.trim()) {
        res.status(400).json({ error: 'اكتب وصف المشهد لتوليد الصورة.' });
        return;
      }
      const tempPng = path.join(
        RENDERS_DIR,
        `broll_gen_${crypto.randomUUID()}.png`,
      );
      const result = await generateBRollVisualImage({
        prompt: prompt.trim(),
        genre: genre || 'دراما',
        aspectRatio: aspectRatio || '9:16',
        outputImagePath: tempPng,
      });
      const imgBuf = fs.readFileSync(tempPng);
      fs.unlinkSync(tempPng);
      res.json({
        imageDataUrl: `data:image/png;base64,${imgBuf.toString('base64')}`,
        provider: result.provider,
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'تعذر توليد الصورة.',
      });
    }
  },
);

// ======================= PROJECTS, AUTO-SAVE, RESUME & RENDER =======================

app.get('/api/projects', authenticateMiddleware, (req: AuthenticatedRequest, res) => {
  const ownerCodeId = req.principal!.subjectId;
  const rows = db
    .prepare(
      `SELECT id, title, genre, target_duration_min, aspect_ratio, resolution, captions_enabled, music_enabled,
              story_text, narrator_image_path IS NOT NULL AS has_narrator_image, face_lock_json, scenes_json,
              status, progress, current_stage, last_completed_scene_index, output_video_path IS NOT NULL AS has_output_video,
              error_message, created_at, updated_at
       FROM projects WHERE owner_code_id = ? ORDER BY updated_at DESC`,
    )
    .all(ownerCodeId) as Array<Record<string, unknown>>;

  res.json({
    projects: rows.map((r) => ({
      ...r,
      captionsEnabled: Boolean(r.captions_enabled),
      musicEnabled: Boolean(r.music_enabled),
      hasNarratorImage: Boolean(r.has_narrator_image),
      hasOutputVideo: Boolean(r.has_output_video),
      faceLock: r.face_lock_json ? JSON.parse(String(r.face_lock_json)) : null,
      scenes: JSON.parse(String(r.scenes_json || '[]')),
    })),
  });
});

app.post('/api/projects', authenticateMiddleware, (req: AuthenticatedRequest, res) => {
  const ownerCodeId = req.principal!.subjectId;
  const body = req.body as {
    title?: string;
    genre?: string;
    targetDurationMin?: number;
    aspectRatio?: string;
    resolution?: string;
    captionsEnabled?: boolean;
    musicEnabled?: boolean;
    storyText?: string;
    scenes?: GeneratedScene[];
  };

  const id = `prj_${crypto.randomUUID()}`;
  const now = new Date().toISOString();
  const durationMin = [5, 7, 10].includes(Number(body.targetDurationMin))
    ? Number(body.targetDurationMin)
    : 5;

  db.prepare(
    `INSERT INTO projects (
      id, owner_code_id, title, genre, target_duration_min, aspect_ratio, resolution,
      captions_enabled, music_enabled, story_text, scenes_json, status, progress, current_stage, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', 0, 'مسودة محفوظة تلقائياً', ?, ?)`,
  ).run(
    id,
    ownerCodeId,
    body.title?.trim() || 'مشروع جديد من الخيال',
    body.genre || 'دراما',
    durationMin,
    body.aspectRatio || '9:16',
    body.resolution || '720p',
    body.captionsEnabled !== false ? 1 : 0,
    body.musicEnabled !== false ? 1 : 0,
    body.storyText || '',
    JSON.stringify(body.scenes || []),
    now,
    now,
  );

  res.json({ id });
});

app.put('/api/projects/:id', authenticateMiddleware, (req: AuthenticatedRequest, res) => {
  const ownerCodeId = req.principal!.subjectId;
  const projectId = String(req.params.id);
  const body = req.body as {
    title?: string;
    genre?: string;
    targetDurationMin?: number;
    aspectRatio?: string;
    resolution?: string;
    captionsEnabled?: boolean;
    musicEnabled?: boolean;
    storyText?: string;
    scenes?: GeneratedScene[];
  };

  const durationMin = [5, 7, 10].includes(Number(body.targetDurationMin))
    ? Number(body.targetDurationMin)
    : 5;

  const result = db
    .prepare(
      `UPDATE projects SET
         title = COALESCE(?, title),
         genre = COALESCE(?, genre),
         target_duration_min = ?,
         aspect_ratio = COALESCE(?, aspect_ratio),
         resolution = COALESCE(?, resolution),
         captions_enabled = ?,
         music_enabled = ?,
         story_text = COALESCE(?, story_text),
         scenes_json = COALESCE(?, scenes_json),
         updated_at = ?
       WHERE id = ? AND owner_code_id = ?`,
    )
    .run(
      body.title ?? null,
      body.genre ?? null,
      durationMin,
      body.aspectRatio ?? null,
      body.resolution ?? null,
      body.captionsEnabled !== false ? 1 : 0,
      body.musicEnabled !== false ? 1 : 0,
      body.storyText ?? null,
      body.scenes ? JSON.stringify(body.scenes) : null,
      new Date().toISOString(),
      projectId,
      ownerCodeId,
    );

  if (result.changes === 0) {
    res.status(404).json({ error: 'المشروع غير موجود.' });
    return;
  }
  res.json({ ok: true, savedAt: new Date().toISOString() });
});

app.post(
  '/api/projects/:id/duplicate',
  authenticateMiddleware,
  (req: AuthenticatedRequest, res) => {
    const ownerCodeId = req.principal!.subjectId;
    const src = db
      .prepare('SELECT * FROM projects WHERE id = ? AND owner_code_id = ?')
      .get(String(req.params.id), ownerCodeId) as
      | {
          title: string;
          genre: string;
          target_duration_min: number;
          aspect_ratio: string;
          resolution: string;
          captions_enabled: number;
          music_enabled: number;
          story_text: string;
          narrator_image_path: string | null;
          face_lock_json: string | null;
          scenes_json: string;
        }
      | undefined;
    if (!src) {
      res.status(404).json({ error: 'المشروع غير موجود.' });
      return;
    }
    const newId = `prj_${crypto.randomUUID()}`;
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO projects (
        id, owner_code_id, title, genre, target_duration_min, aspect_ratio, resolution,
        captions_enabled, music_enabled, story_text, narrator_image_path, face_lock_json, scenes_json,
        status, progress, current_stage, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', 0, 'نسخة مكررة', ?, ?)`,
    ).run(
      newId,
      ownerCodeId,
      `${src.title} (نسخة)`,
      src.genre,
      src.target_duration_min,
      src.aspect_ratio,
      src.resolution,
      src.captions_enabled,
      src.music_enabled,
      src.story_text,
      src.narrator_image_path,
      src.face_lock_json,
      src.scenes_json,
      now,
      now,
    );
    res.json({ id: newId });
  },
);

app.delete(
  '/api/projects/:id',
  authenticateMiddleware,
  (req: AuthenticatedRequest, res) => {
    const ownerCodeId = req.principal!.subjectId;
    const projectId = String(req.params.id);
    const result = db
      .prepare('DELETE FROM projects WHERE id = ? AND owner_code_id = ?')
      .run(projectId, ownerCodeId);
    if (result.changes === 0) {
      res.status(404).json({ error: 'المشروع غير موجود.' });
      return;
    }
    const renderFolder = assertPathInside(
      RENDERS_DIR,
      path.join(RENDERS_DIR, projectId),
    );
    if (fs.existsSync(renderFolder)) {
      fs.rmSync(renderFolder, { recursive: true, force: true });
    }
    res.json({ ok: true });
  },
);

app.post(
  '/api/projects/:id/narrator-image',
  authenticateMiddleware,
  memoryUpload.single('image'),
  async (req: AuthenticatedRequest, res) => {
    try {
      const ownerCodeId = req.principal!.subjectId;
      const projectId = String(req.params.id);
      if (!req.file) {
        res.status(400).json({ error: 'ارفع صورة الراوي أولاً.' });
        return;
      }

      const ext = req.file.mimetype.includes('png') ? 'png' : 'jpg';
      const encryptedPath = saveEncryptedUpload(ownerCodeId, req.file.buffer, ext);
      // Face-lock analysis must never block saving the photo: if the AI
      // analysis fails (model/quota/network), save the photo anyway and
      // mark the face lock as pending so it can be retried at render time.
      let faceLock: Awaited<ReturnType<typeof analyzeFaceLockProfile>> | null =
        null;
      try {
        faceLock = await analyzeFaceLockProfile(
          req.file.buffer,
          req.file.mimetype,
        );
      } catch (analysisErr) {
        console.error('Face-lock analysis failed, saving photo without it:', analysisErr);
      }

      db.prepare(
        'UPDATE projects SET narrator_image_path = ?, face_lock_json = ?, updated_at = ? WHERE id = ? AND owner_code_id = ?',
      ).run(
        encryptedPath,
        JSON.stringify(faceLock),
        new Date().toISOString(),
        projectId,
        ownerCodeId,
      );

      res.json({ faceLock, hasNarratorImage: true });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'تعذر تحليل وقفل ملامح الصورة.',
      });
    }
  },
);

app.get(
  '/api/projects/:id/narrator-image',
  authenticateMiddleware,
  (req: AuthenticatedRequest, res) => {
    const row = db
      .prepare(
        'SELECT narrator_image_path FROM projects WHERE id = ? AND owner_code_id = ?',
      )
      .get(String(req.params.id), req.principal!.subjectId) as
      | { narrator_image_path: string | null }
      | undefined;

    if (!row?.narrator_image_path || !fs.existsSync(row.narrator_image_path)) {
      res.status(404).end();
      return;
    }
    const imgBuf = loadDecryptedUpload(row.narrator_image_path);
    res.setHeader('Content-Type', 'image/jpeg');
    res.send(imgBuf);
  },
);

app.post(
  '/api/projects/:id/render',
  authenticateMiddleware,
  (req: AuthenticatedRequest, res) => {
    const principal = req.principal!;
    const projectId = String(req.params.id);
    const { singleSceneIndex } = (req.body || {}) as { singleSceneIndex?: number };

    if (principal.role === 'user' && typeof singleSceneIndex !== 'number') {
      const codeRow = db
        .prepare('SELECT max_credits, used_credits FROM activation_codes WHERE id = ?')
        .get(principal.subjectId) as
        | { max_credits: number; used_credits: number }
        | undefined;
      if (!codeRow || codeRow.used_credits >= codeRow.max_credits) {
        res.status(403).json({
          error:
            'انتهى رصيد الفيديوهات المتاح لكود التفعيل. تواصل مع المالك لزيادة الرصيد.',
        });
        return;
      }
    }

    const project = db
      .prepare('SELECT id FROM projects WHERE id = ? AND owner_code_id = ?')
      .get(projectId, principal.subjectId);
    if (!project) {
      res.status(404).json({ error: 'المشروع غير موجود.' });
      return;
    }

    enqueueProjectRender(projectId, principal.subjectId, singleSceneIndex);
    res.json({ ok: true, message: 'بدأ التجهيز في الخلفية.' });
  },
);

app.get(
  '/api/projects/:id/status',
  authenticateMiddleware,
  (req: AuthenticatedRequest, res) => {
    const row = db
      .prepare(
        `SELECT id, status, progress, current_stage, last_completed_scene_index,
                scenes_json, output_video_path IS NOT NULL AS has_output_video, error_message
         FROM projects WHERE id = ? AND owner_code_id = ?`,
      )
      .get(String(req.params.id), req.principal!.subjectId) as
      | Record<string, unknown>
      | undefined;
    if (!row) {
      res.status(404).json({ error: 'المشروع غير موجود.' });
      return;
    }
    res.json({
      id: row.id,
      status: row.status,
      progress: row.progress,
      currentStage: row.current_stage,
      lastCompletedSceneIndex: row.last_completed_scene_index,
      scenes: JSON.parse(String(row.scenes_json || '[]')),
      hasOutputVideo: Boolean(row.has_output_video),
      errorMessage: row.error_message,
    });
  },
);

app.get(
  '/api/projects/:id/video',
  authenticateMiddleware,
  (req: AuthenticatedRequest, res) => {
    const row = db
      .prepare(
        'SELECT output_video_path, title FROM projects WHERE id = ? AND owner_code_id = ?',
      )
      .get(String(req.params.id), req.principal!.subjectId) as
      | { output_video_path: string | null; title: string }
      | undefined;

    if (!row?.output_video_path || !fs.existsSync(row.output_video_path)) {
      res.status(404).json({ error: 'ملف الفيديو غير متاح بعد.' });
      return;
    }

    const safePath = assertPathInside(RENDERS_DIR, row.output_video_path);
    if (req.query.download === '1') {
      res.download(safePath, `DreamVideoAI_${req.params.id}.mp4`);
      return;
    }
    res.sendFile(safePath);
  },
);

// ======================= OAUTH PUBLISHING & CRON SCHEDULER =======================

app.get('/api/publishing/status', authenticateMiddleware, (req: AuthenticatedRequest, res) => {
  const ownerCodeId = req.principal!.subjectId;
  const accounts = db
    .prepare(
      'SELECT platform, account_name, updated_at FROM oauth_accounts WHERE owner_code_id = ?',
    )
    .all(ownerCodeId);
  const posts = db
    .prepare(
      'SELECT * FROM scheduled_posts WHERE owner_code_id = ? ORDER BY scheduled_at DESC LIMIT 40',
    )
    .all(ownerCodeId);
  res.json({
    capabilities: getOAuthCapabilities(),
    accounts,
    posts,
  });
});

app.get(
  '/api/oauth/:platform/url',
  authenticateMiddleware,
  (req: AuthenticatedRequest, res) => {
    try {
      const platform = req.params.platform;
      const ownerCodeId = req.principal!.subjectId;
      if (platform === 'youtube') {
        res.json({ url: buildYouTubeAuthUrl(ownerCodeId) });
        return;
      }
      if (platform === 'tiktok') {
        res.json({ url: buildTikTokAuthUrl(ownerCodeId) });
        return;
      }
      res.status(400).json({ error: 'منصة غير مدعومة.' });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'تعذر إنشاء رابط الربط.',
      });
    }
  },
);

app.get(
  ['/api/oauth/youtube/callback', '/api/oauth/youtube/callback/'],
  async (req, res) => {
    try {
      const code = String(req.query.code || '');
      const state = String(req.query.state || '');
      const parsed = verifySignedOAuthState(state);
      if (!code || !parsed || parsed.platform !== 'youtube') {
        res.status(400).send('Invalid OAuth callback state');
        return;
      }
      await exchangeYouTubeCode(code, parsed.ownerCodeId);
      res.send(`<!doctype html><html dir="rtl" lang="ar"><body>
        <script>
          if (window.opener) {
            window.opener.postMessage({ type: 'OAUTH_AUTH_SUCCESS', platform: 'youtube' }, '*');
            window.close();
          } else {
            window.location.href = '/';
          }
        </script>
        <p>تم ربط حساب يوتيوب بنجاح. يمكنك إغلاق هذه النافذة.</p>
      </body></html>`);
    } catch (err) {
      res
        .status(500)
        .send(err instanceof Error ? err.message : 'YouTube OAuth Error');
    }
  },
);

app.get(
  ['/api/oauth/tiktok/callback', '/api/oauth/tiktok/callback/'],
  async (req, res) => {
    try {
      const code = String(req.query.code || '');
      const state = String(req.query.state || '');
      const parsed = verifySignedOAuthState(state);
      if (!code || !parsed || parsed.platform !== 'tiktok') {
        res.status(400).send('Invalid OAuth callback state');
        return;
      }
      await exchangeTikTokCode(code, parsed.ownerCodeId);
      res.send(`<!doctype html><html dir="rtl" lang="ar"><body>
        <script>
          if (window.opener) {
            window.opener.postMessage({ type: 'OAUTH_AUTH_SUCCESS', platform: 'tiktok' }, '*');
            window.close();
          } else {
            window.location.href = '/';
          }
        </script>
        <p>تم ربط حساب تيك توك بنجاح. يمكنك إغلاق هذه النافذة.</p>
      </body></html>`);
    } catch (err) {
      res
        .status(500)
        .send(err instanceof Error ? err.message : 'TikTok OAuth Error');
    }
  },
);

app.delete(
  '/api/oauth/:platform',
  authenticateMiddleware,
  (req: AuthenticatedRequest, res) => {
    db.prepare(
      'DELETE FROM oauth_accounts WHERE owner_code_id = ? AND platform = ?',
    ).run(req.principal!.subjectId, String(req.params.platform));
    res.json({ ok: true });
  },
);

app.post(
  '/api/publishing/publish-now',
  authenticateMiddleware,
  async (req: AuthenticatedRequest, res) => {
    try {
      const ownerCodeId = req.principal!.subjectId;
      const { projectId, platform, title, description, hashtags } = req.body as {
        projectId?: string;
        platform?: 'youtube' | 'tiktok';
        title?: string;
        description?: string;
        hashtags?: string;
      };
      if (!projectId || !platform || !title) {
        res.status(400).json({ error: 'بيانات النشر غير مكتملة.' });
        return;
      }
      const result = await publishVideoToPlatform({
        ownerCodeId,
        projectId,
        platform,
        title,
        description: description || '',
        hashtags: hashtags || '#DreamVideoAI',
      });
      res.json({ ok: true, publishedUrl: result.publishedUrl });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'فشل رفع الفيديو.',
      });
    }
  },
);

app.post(
  '/api/publishing/schedule',
  authenticateMiddleware,
  (req: AuthenticatedRequest, res) => {
    const ownerCodeId = req.principal!.subjectId;
    const { projectId, platform, title, description, hashtags, scheduledAt } =
      req.body as {
        projectId?: string;
        platform?: 'youtube' | 'tiktok';
        title?: string;
        description?: string;
        hashtags?: string;
        scheduledAt?: string;
      };

    if (!projectId || !platform || !title || !scheduledAt) {
      res.status(400).json({ error: 'حدد المشروع والمنصة وتاريخ وساعة النشر.' });
      return;
    }

    const id = `pst_${crypto.randomUUID()}`;
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO scheduled_posts (id, owner_code_id, project_id, platform, title, description, hashtags, scheduled_at, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'scheduled', ?, ?)`,
    ).run(
      id,
      ownerCodeId,
      projectId,
      platform,
      title,
      description || '',
      hashtags || '#DreamVideoAI',
      new Date(scheduledAt).toISOString(),
      now,
      now,
    );

    res.json({ id, ok: true });
  },
);

// ======================= NOTIFICATIONS =======================

app.get('/api/notifications', authenticateMiddleware, (req: AuthenticatedRequest, res) => {
  const rows = db
    .prepare(
      'SELECT * FROM notifications WHERE owner_code_id = ? ORDER BY created_at DESC LIMIT 30',
    )
    .all(req.principal!.subjectId);
  res.json({ notifications: rows });
});

app.post(
  '/api/notifications/read-all',
  authenticateMiddleware,
  (req: AuthenticatedRequest, res) => {
    db.prepare('UPDATE notifications SET is_read = 1 WHERE owner_code_id = ?').run(
      req.principal!.subjectId,
    );
    res.json({ ok: true });
  },
);

// ======================= VITE / STATIC SERVER BOOT =======================

async function startServer() {
  startBackgroundPublishScheduler();

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false, ws: false },
      appType: 'spa',
    });
    // HMR is disabled in the preview iframe; provide Vite's client API without opening a WebSocket.
    app.get('/@vite/client', (_req, res) => {
      res.type('application/javascript; charset=utf-8').send(`
const sheetsMap = new Map();
export function updateStyle(id, content) {
  let style = sheetsMap.get(id);
  if (!style) {
    style = document.createElement('style');
    style.setAttribute('type', 'text/css');
    style.setAttribute('data-vite-dev-id', id);
    style.textContent = content;
    document.head.appendChild(style);
    sheetsMap.set(id, style);
  } else {
    style.textContent = content;
  }
}
export function removeStyle(id) {
  const style = sheetsMap.get(id);
  if (style) {
    style.remove();
    sheetsMap.delete(id);
  }
}
export function createHotContext() {
  return {
    data: {},
    accept() {},
    acceptExports() {},
    dispose() {},
    prune() {},
    invalidate() {},
    on() {},
    off() {},
    send() {},
  };
}
export function injectQuery(url, queryToInject) {
  if (url[0] !== '.' && url[0] !== '/') return url;
  const pathname = url.replace(/[?#].*$/, '');
  const { search, hash } = new URL(url, 'http://vite.dev');
  return \`\${pathname}?\${queryToInject}\${search ? '&' + search.slice(1) : ''}\${hash || ''}\`;
}
export class ErrorOverlay extends HTMLElement {}
`);
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Dream Video AI server running on http://0.0.0.0:${PORT}`);
  });
}

void startServer();
