import 'dotenv/config';
import express from 'express';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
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
  probeMediaDurationSec,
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
  revealActivationCode,
  rotateRefreshToken,
  setRefreshCookie,
  verifyCookieCsrf,
} from './server/auth.ts';
import {
  assertPathInside,
  db,
  NARRATIONS_DIR,
  RENDERS_DIR,
  UPLOADS_DIR,
} from './server/db.ts';
import {
  clearKeyCheck,
  recordKeyCheck,
  serviceKeyChecks,
  testServiceKey,
} from './server/keyValidation.ts';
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
import { getJwtSecret } from './server/crypto.ts';
import {
  convertAudioToSpeechWav,
  enqueueProjectRender,
  getRenderPreflightError,
  getRenderPreflightWarnings,
  loadDecryptedUpload,
  saveEncryptedUpload,
  splitNarrationIntoSceneSegments,
} from './server/videoPipeline.ts';
import {
  BUILTIN_VOICES,
  deleteCustomVoice,
  getCustomVoiceDecryptedAudio,
  getCustomVoiceRecord,
  listUserCustomVoices,
  renameCustomVoice,
  saveEncryptedCustomVoice,
  VOICE_TONES,
} from './server/voices.ts';
import { cloneEngineStatus, ensureCloneVoice } from './server/voiceClone.ts';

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

/**
 * Free-form video duration (v1.1.3): the owner types minutes + seconds
 * himself. Accepts targetDurationSec (preferred) or the legacy
 * targetDurationMin; the valid total range is 30 seconds .. 30 minutes.
 * Returns null when a duration was supplied but is out of range.
 */
const MIN_DURATION_SEC = 30;
const MAX_DURATION_SEC = 30 * 60;
function parseTargetDurationSec(body: {
  targetDurationSec?: unknown;
  targetDurationMin?: unknown;
}): number | null {
  const rawSec = Number(body.targetDurationSec);
  if (body.targetDurationSec !== undefined && Number.isFinite(rawSec)) {
    const s = Math.round(rawSec);
    return s >= MIN_DURATION_SEC && s <= MAX_DURATION_SEC ? s : null;
  }
  const rawMin = Number(body.targetDurationMin);
  if (body.targetDurationMin !== undefined && Number.isFinite(rawMin)) {
    const s = Math.round(rawMin * 60);
    return s >= MIN_DURATION_SEC && s <= MAX_DURATION_SEC ? s : null;
  }
  return 5 * 60; // default when nothing was supplied
}

const DURATION_RANGE_ERROR =
  'مدة الفيديو لازم تكون من 30 ثانية إلى 30 دقيقة — راجع خانتي الدقائق والثواني.';

/**
 * Short-lived signed download tokens (v1.1.3): the web UI asks for one
 * while authenticated, then points the browser/WebView at the file URL.
 * The Android DownloadListener can then save the MP4 through the system
 * DownloadManager — no blob: URL, no navigation away from the app.
 */
function signVideoDownloadToken(projectId: string, subjectId: string): string {
  const exp = Date.now() + 10 * 60 * 1000;
  const payload = `${projectId}.${subjectId}.${exp}`;
  const sig = crypto
    .createHmac('sha256', getJwtSecret())
    .update(payload)
    .digest('base64url');
  return `${Buffer.from(payload, 'utf8').toString('base64url')}.${sig}`;
}

function verifyVideoDownloadToken(
  token: string,
  projectId: string,
): string | null {
  try {
    const [payloadB64, sig] = String(token).split('.');
    if (!payloadB64 || !sig) return null;
    const payload = Buffer.from(payloadB64, 'base64url').toString('utf8');
    const expected = crypto
      .createHmac('sha256', getJwtSecret())
      .update(payload)
      .digest('base64url');
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const [pid, subjectId, expStr] = payload.split('.');
    if (pid !== projectId || !subjectId) return null;
    if (!expStr || Number(expStr) < Date.now()) return null;
    return subjectId;
  } catch {
    return null;
  }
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
    // Also returned in the body so the client can persist it in
    // localStorage: WebView cookie storage proved unreliable on the
    // codespace domain («الكود مش ثابت»). The token stays device-bound
    // and revocable server-side either way.
    refreshToken: result.refreshToken,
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
    refreshToken: result.refreshToken,
  });
});

app.post('/api/auth/refresh', (req, res) => {
  if (!verifyCookieCsrf(req)) {
    res.status(403).json({ error: 'طلب غير مصرح به.' });
    return;
  }
  const { deviceFingerprint, refreshToken: bodyRefreshToken } = (req.body ||
    {}) as { deviceFingerprint?: string; refreshToken?: string };
  // Cookie first; the localStorage-persisted token is the fallback for
  // WebViews/domains where the cookie does not survive an app restart.
  const rawRefresh =
    parseCookieHeader(req, 'dv_refresh') ||
    (typeof bodyRefreshToken === 'string' && bodyRefreshToken
      ? bodyRefreshToken
      : null);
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
    // The client persists this rotation in localStorage so the NEXT
    // restart uses the fresh token even if the cookie was lost.
    refreshToken: rotated.refreshToken,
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
    const rows = db
      .prepare(
        `SELECT id, code_prefix, code_encrypted, label, is_active, expires_at, max_credits, used_credits,
                device_fingerprint_hash IS NOT NULL AS device_bound, device_label, failed_attempts, locked_until, created_at, last_login_at
         FROM activation_codes ORDER BY created_at DESC`,
      )
      .all() as Array<Record<string, unknown>>;
    // v1.2.10: the owner asked to SEE and COPY his codes from the admin
    // panel. Admin-only endpoint: attach the decrypted plain code when
    // one is stored (null for legacy hash-only codes). Never log it.
    const codes = rows.map(({ code_encrypted, ...rest }) => ({
      ...rest,
      plain_code: revealActivationCode(code_encrypted as string | null),
    }));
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
    res.json({ keys: serviceKeyStatus(), checks: serviceKeyChecks() });
  },
);

app.post(
  '/api/admin/service-keys',
  authenticateMiddleware,
  requireAdminMiddleware,
  async (req, res) => {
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
    // v1.1.5: a save is immediately followed by a LIVE test of the key
    // (one minimal real provider call), so the admin sees «المفتاح شغال»
    // or the exact sanitized reason it was rejected — not a silent save.
    if (!value.trim()) {
      clearKeyCheck(name);
      res.json({ ok: true, keys: serviceKeyStatus(), checks: serviceKeyChecks(), test: null });
      return;
    }
    const test = await testServiceKey(name, value);
    if (test) recordKeyCheck(name, test);
    res.json({
      ok: true,
      keys: serviceKeyStatus(),
      checks: serviceKeyChecks(),
      test: test ? { name, ...test } : null,
    });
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
    // v1.2.16: which real-cloning engines the owner has configured
    // (booleans only) so the studio can label clone voices honestly.
    cloneEngines: cloneEngineStatus(),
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

// ======================= REAL VOICE CLONING («صوتي المستنسخ», v1.2.16) =======================
// The owner uploads/records ONE sample of his own voice; the profile is
// stored encrypted like every custom voice, and the clone itself is
// created once on the configured engine (ElevenLabs IVC, cached voice
// id — or XTTS, which needs no remote creation). Activation is honest:
// when no engine is configured the profile is saved with status
// 'not_configured' and a clear Arabic message instead of a fake clone.

app.post(
  '/api/voices/clone',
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
        res.status(400).json({ error: 'ارفع عينة صوتية أو سجّل صوتك من الميكروفون أولاً.' });
        return;
      }
      if (!name || !name.trim()) {
        res.status(400).json({ error: 'اكتب اسماً للصوت المستنسخ قبل الحفظ.' });
        return;
      }

      // Probe the real duration: a usable clone sample is 30–60s; the
      // hard floor is 10s (shorter samples clone badly — say so).
      let probedDuration = Number(durationSec || 0);
      const probePath = path.join(
        RENDERS_DIR,
        `clone_probe_${crypto.randomUUID()}.bin`,
      );
      try {
        fs.writeFileSync(probePath, req.file.buffer);
        const d = await probeMediaDurationSec(probePath);
        if (Number.isFinite(d) && d > 0) probedDuration = d;
      } catch {
        // Probe is best-effort; the client-reported duration stands.
      } finally {
        try {
          fs.unlinkSync(probePath);
        } catch {
          // Ignore cleanup error
        }
      }
      if (probedDuration > 0 && probedDuration < 10) {
        res.status(400).json({
          error: 'العينة قصيرة جداً للاستنساخ — سجّل من 30 إلى 60 ثانية بصوتك الطبيعي وحاول مرة أخرى.',
        });
        return;
      }

      const safeCategory = ['رجل', 'ست', 'طفل', 'راوي', 'رعب'].includes(
        category || '',
      )
        ? category!
        : 'راوي';

      const saved = saveEncryptedCustomVoice({
        ownerCodeId,
        name: name.trim(),
        category: safeCategory,
        rawBuffer: req.file.buffer,
        mimeType: req.file.mimetype || 'audio/wav',
        durationSec: probedDuration > 0 ? probedDuration : 30,
        voiceProfile: {
          prebuiltVoice: 'Fenrir',
          pitchFactor: 1.0,
          styleDescription:
            'الصوت الحقيقي للمستخدم نفسه — استنساخ صوتي من عينته الخاصة، لا يُستبدل بأي صوت مكتبة.',
          timbreNotes: 'استنساخ صوتي حقيقي من عينة المستخدم (ElevenLabs / XTTS)',
        },
        kind: 'clone',
      });

      // Try to activate the clone right away; whatever happens, the
      // profile + its honest status are what the client shows.
      try {
        const activated = await ensureCloneVoice(saved.id, ownerCodeId);
        res.status(201).json({
          voice: activated,
          cloneStatus: activated.cloneStatus,
          message:
            activated.cloneStatus === 'ready'
              ? 'تم إنشاء صوتك المستنسخ وهو جاهز للاستخدام.'
              : undefined,
        });
      } catch (err) {
        const record = getCustomVoiceRecord(saved.id, ownerCodeId) || saved;
        res.status(201).json({
          voice: record,
          cloneStatus: record.cloneStatus,
          message:
            err instanceof Error
              ? err.message
              : 'تم حفظ العينة لكن تعذر تفعيل الاستنساخ الآن.',
        });
      }
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'تعذر حفظ الصوت المستنسخ.',
      });
    }
  },
);

app.post(
  '/api/voices/clone/:id/activate',
  authenticateMiddleware,
  async (req: AuthenticatedRequest, res) => {
    const ownerCodeId = req.principal!.subjectId;
    const voiceId = String(req.params.id);
    const existing = getCustomVoiceRecord(voiceId, ownerCodeId);
    if (!existing) {
      res.status(404).json({ error: 'الصوت غير موجود.' });
      return;
    }
    if (existing.kind !== 'clone') {
      res.status(400).json({ error: 'هذا الصوت ليس صوتاً مستنسخاً.' });
      return;
    }
    try {
      const activated = await ensureCloneVoice(voiceId, ownerCodeId);
      res.json({ voice: activated, cloneStatus: activated.cloneStatus });
    } catch (err) {
      const record = getCustomVoiceRecord(voiceId, ownerCodeId) || existing;
      res.status(400).json({
        error:
          err instanceof Error ? err.message : 'تعذر تفعيل الاستنساخ الآن.',
        voice: record,
        cloneStatus: record.cloneStatus,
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
      const { storyText, genre, targetDurationMin, targetDurationSec, defaultVoiceId } =
        req.body as {
          storyText?: string;
          genre?: string;
          targetDurationMin?: number;
          targetDurationSec?: number;
          defaultVoiceId?: string;
        };
      if (!storyText || storyText.trim().length < 5) {
        res.status(400).json({ error: 'اكتب القصة أو سجلها بالصوت أولاً.' });
        return;
      }
      // Free-form duration (v1.1.3): any total from 30 seconds to 30 minutes.
      const durationSec = parseTargetDurationSec({
        targetDurationSec,
        targetDurationMin,
      });
      if (durationSec === null) {
        res.status(400).json({ error: DURATION_RANGE_ERROR });
        return;
      }

      const scenes = await generateFullLengthScenes({
        storyText: storyText.trim(),
        genre: genre || 'دراما',
        targetDurationSec: durationSec,
        defaultVoiceId: defaultVoiceId || 'tarek',
      });
      res.json({
        scenes,
        targetDurationSec: durationSec,
        targetDurationMin: Math.round(durationSec / 60),
      });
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
      `SELECT id, title, genre, target_duration_min, target_duration_sec, aspect_ratio, resolution, captions_enabled, music_enabled,
              story_text, narrator_image_path IS NOT NULL AS has_narrator_image, face_lock_json, scenes_json,
              narration_audio_path IS NOT NULL AS has_narration, narration_segments_json, narrator_animation_mode,
              status, progress, current_stage, last_completed_scene_index, output_video_path IS NOT NULL AS has_output_video,
              error_message, created_at, updated_at
       FROM projects WHERE owner_code_id = ? ORDER BY updated_at DESC`,
    )
    .all(ownerCodeId) as Array<Record<string, unknown>>;

  res.json({
    projects: rows.map((r) => {
      // narration_segments_json holds server file paths — never ship it;
      // the client gets only the mapped scene indices.
      const { narration_segments_json: _segmentsJson, ...rest } = r;
      let narrationSegmentScenes: number[] = [];
      try {
        const segs = JSON.parse(String(r.narration_segments_json || '[]')) as Array<{
          sceneIndex: number;
        }>;
        narrationSegmentScenes = segs.map((s) => s.sceneIndex);
      } catch {
        narrationSegmentScenes = [];
      }
      return {
        ...rest,
        captionsEnabled: Boolean(r.captions_enabled),
        musicEnabled: Boolean(r.music_enabled),
        hasNarratorImage: Boolean(r.has_narrator_image),
        hasOutputVideo: Boolean(r.has_output_video),
        // v1.2.16 «تسجيلي أنا»: does the project carry the owner's own
        // narration, and which scene indices have a matched segment.
        hasNarration: Boolean(r.has_narration),
        narrationSegmentScenes,
        // v1.2.17: per-project narrator animation mode — anything that
        // is not exactly 'acting' is the classic lip-sync mode.
        narratorAnimationMode:
          r.narrator_animation_mode === 'acting' ? 'acting' : 'lipsync',
        faceLock: r.face_lock_json ? JSON.parse(String(r.face_lock_json)) : null,
        scenes: JSON.parse(String(r.scenes_json || '[]')),
      };
    }),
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
    narratorAnimationMode?: string;
  };

  const id = `prj_${crypto.randomUUID()}`;
  const now = new Date().toISOString();
  const durationSec = parseTargetDurationSec(body);
  if (durationSec === null) {
    res.status(400).json({ error: DURATION_RANGE_ERROR });
    return;
  }

  db.prepare(
    `INSERT INTO projects (
      id, owner_code_id, title, genre, target_duration_min, target_duration_sec, aspect_ratio, resolution,
      captions_enabled, music_enabled, story_text, scenes_json, narrator_animation_mode, status, progress, current_stage, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', 0, 'مسودة محفوظة تلقائياً', ?, ?)`,
  ).run(
    id,
    ownerCodeId,
    body.title?.trim() || 'مشروع جديد من الخيال',
    body.genre || 'دراما',
    Math.round(durationSec / 60),
    durationSec,
    body.aspectRatio || '9:16',
    body.resolution || '720p',
    body.captionsEnabled !== false ? 1 : 0,
    body.musicEnabled !== false ? 1 : 0,
    body.storyText || '',
    JSON.stringify(body.scenes || []),
    body.narratorAnimationMode === 'acting' ? 'acting' : 'lipsync',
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
    narratorAnimationMode?: string;
  };

  const durationSec = parseTargetDurationSec(body);
  if (durationSec === null) {
    res.status(400).json({ error: DURATION_RANGE_ERROR });
    return;
  }

  const result = db
    .prepare(
      `UPDATE projects SET
         title = COALESCE(?, title),
         genre = COALESCE(?, genre),
         target_duration_min = ?,
         target_duration_sec = ?,
         aspect_ratio = COALESCE(?, aspect_ratio),
         resolution = COALESCE(?, resolution),
         captions_enabled = ?,
         music_enabled = ?,
         story_text = COALESCE(?, story_text),
         scenes_json = COALESCE(?, scenes_json),
         narrator_animation_mode = COALESCE(?, narrator_animation_mode),
         updated_at = ?
       WHERE id = ? AND owner_code_id = ?`,
    )
    .run(
      body.title ?? null,
      body.genre ?? null,
      Math.round(durationSec / 60),
      durationSec,
      body.aspectRatio ?? null,
      body.resolution ?? null,
      body.captionsEnabled !== false ? 1 : 0,
      body.musicEnabled !== false ? 1 : 0,
      body.storyText ?? null,
      body.scenes ? JSON.stringify(body.scenes) : null,
      body.narratorAnimationMode === 'acting'
        ? 'acting'
        : body.narratorAnimationMode === 'lipsync'
          ? 'lipsync'
          : null,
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
          target_duration_sec: number | null;
          aspect_ratio: string;
          resolution: string;
          captions_enabled: number;
          music_enabled: number;
          story_text: string;
          narrator_image_path: string | null;
          face_lock_json: string | null;
          scenes_json: string;
          narrator_animation_mode: string | null;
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
        id, owner_code_id, title, genre, target_duration_min, target_duration_sec, aspect_ratio, resolution,
        captions_enabled, music_enabled, story_text, narrator_image_path, face_lock_json, scenes_json,
        narrator_animation_mode, status, progress, current_stage, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', 0, 'نسخة مكررة', ?, ?)`,
    ).run(
      newId,
      ownerCodeId,
      `${src.title} (نسخة)`,
      src.genre,
      src.target_duration_min,
      src.target_duration_sec ?? src.target_duration_min * 60,
      src.aspect_ratio,
      src.resolution,
      src.captions_enabled,
      src.music_enabled,
      src.story_text,
      src.narrator_image_path,
      src.face_lock_json,
      src.scenes_json,
      src.narrator_animation_mode === 'acting' ? 'acting' : 'lipsync',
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

// ======================= «تسجيلي أنا» — OWNER'S OWN RECORDINGS (v1.2.16) =======================
// B1: a per-scene recorded clip replaces TTS for that scene verbatim.
// B2: one full narration recording is silence-split across the scenes;
//     scenes without a matched segment keep their normal TTS voice.
// Both store the original encrypted (same vault as every upload) and
// report exactly what was matched — never a silent substitution.

function loadProjectScenes(
  projectId: string,
  ownerCodeId: string,
): { scenes: GeneratedScene[] } | null {
  const row = db
    .prepare('SELECT scenes_json FROM projects WHERE id = ? AND owner_code_id = ?')
    .get(projectId, ownerCodeId) as { scenes_json: string } | undefined;
  if (!row) return null;
  try {
    return { scenes: JSON.parse(row.scenes_json || '[]') as GeneratedScene[] };
  } catch {
    return { scenes: [] };
  }
}

function saveProjectScenes(
  projectId: string,
  ownerCodeId: string,
  scenes: GeneratedScene[],
): void {
  db.prepare(
    'UPDATE projects SET scenes_json = ?, updated_at = ? WHERE id = ? AND owner_code_id = ?',
  ).run(JSON.stringify(scenes), new Date().toISOString(), projectId, ownerCodeId);
}

function deleteEncryptedUploadQuiet(encPath: string | null | undefined): void {
  if (!encPath) return;
  try {
    const safe = assertPathInside(UPLOADS_DIR, encPath);
    if (fs.existsSync(safe)) fs.unlinkSync(safe);
  } catch {
    // Best effort only.
  }
}

app.post(
  '/api/projects/:id/scenes/:sceneIndex/audio',
  authenticateMiddleware,
  memoryUpload.single('audio'),
  async (req: AuthenticatedRequest, res) => {
    try {
      const ownerCodeId = req.principal!.subjectId;
      const projectId = String(req.params.id);
      const sceneIndex = Number(req.params.sceneIndex);
      if (!req.file) {
        res.status(400).json({ error: 'ارفع ملفاً صوتياً أو سجّل صوت المشهد أولاً.' });
        return;
      }
      const loaded = loadProjectScenes(projectId, ownerCodeId);
      if (!loaded) {
        res.status(404).json({ error: 'المشروع غير موجود.' });
        return;
      }
      if (
        !Number.isInteger(sceneIndex) ||
        sceneIndex < 0 ||
        sceneIndex >= loaded.scenes.length
      ) {
        res.status(400).json({ error: 'رقم المشهد غير صحيح.' });
        return;
      }

      let durationSec = 0;
      const probePath = path.join(
        RENDERS_DIR,
        `scene_audio_probe_${crypto.randomUUID()}.bin`,
      );
      try {
        fs.writeFileSync(probePath, req.file.buffer);
        const d = await probeMediaDurationSec(probePath);
        if (Number.isFinite(d) && d > 0) durationSec = d;
      } catch {
        // Probe is best-effort.
      } finally {
        try {
          fs.unlinkSync(probePath);
        } catch {
          // Ignore cleanup error
        }
      }
      if (durationSec <= 0) {
        res.status(400).json({ error: 'تعذر قراءة الملف الصوتي — جرّب ملفاً آخر (MP3 / WAV / M4A / WebM).' });
        return;
      }

      const scenes = loaded.scenes;
      deleteEncryptedUploadQuiet(scenes[sceneIndex].customAudioPath);
      const encPath = saveEncryptedUpload(ownerCodeId, req.file.buffer, 'aud');
      scenes[sceneIndex] = {
        ...scenes[sceneIndex],
        customAudioPath: encPath,
        customAudioName: req.file.originalname || 'تسجيل المشهد',
      };
      saveProjectScenes(projectId, ownerCodeId, scenes);
      res.json({
        ok: true,
        sceneIndex,
        durationSec: Number(durationSec.toFixed(2)),
        scene: scenes[sceneIndex],
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'تعذر حفظ تسجيل المشهد.',
      });
    }
  },
);

app.delete(
  '/api/projects/:id/scenes/:sceneIndex/audio',
  authenticateMiddleware,
  (req: AuthenticatedRequest, res) => {
    const ownerCodeId = req.principal!.subjectId;
    const projectId = String(req.params.id);
    const sceneIndex = Number(req.params.sceneIndex);
    const loaded = loadProjectScenes(projectId, ownerCodeId);
    if (!loaded) {
      res.status(404).json({ error: 'المشروع غير موجود.' });
      return;
    }
    if (
      !Number.isInteger(sceneIndex) ||
      sceneIndex < 0 ||
      sceneIndex >= loaded.scenes.length
    ) {
      res.status(400).json({ error: 'رقم المشهد غير صحيح.' });
      return;
    }
    const scenes = loaded.scenes;
    deleteEncryptedUploadQuiet(scenes[sceneIndex].customAudioPath);
    scenes[sceneIndex] = {
      ...scenes[sceneIndex],
      customAudioPath: null,
      customAudioName: null,
    };
    saveProjectScenes(projectId, ownerCodeId, scenes);
    res.json({ ok: true, sceneIndex, scene: scenes[sceneIndex] });
  },
);

app.post(
  '/api/projects/:id/narration',
  authenticateMiddleware,
  memoryUpload.single('audio'),
  async (req: AuthenticatedRequest, res) => {
    const ownerCodeId = req.principal!.subjectId;
    const projectId = String(req.params.id);
    if (!req.file) {
      res.status(400).json({ error: 'ارفع تسجيل التعليق الكامل أو سجّله أولاً.' });
      return;
    }
    const loaded = loadProjectScenes(projectId, ownerCodeId);
    if (!loaded) {
      res.status(404).json({ error: 'المشروع غير موجود.' });
      return;
    }
    if (loaded.scenes.length === 0) {
      res.status(400).json({ error: 'جهّز مشاهد المشروع أولاً ثم ارفع تسجيل التعليق ليتم تقسيمه عليها.' });
      return;
    }

    const tmpSrc = path.join(
      NARRATIONS_DIR,
      `upload_${crypto.randomUUID()}.bin`,
    );
    const tmpWav = `${tmpSrc}.wav`;
    try {
      fs.writeFileSync(tmpSrc, req.file.buffer);
      await convertAudioToSpeechWav(tmpSrc, tmpWav);
      const split = await splitNarrationIntoSceneSegments({
        narrationWavPath: tmpWav,
        projectId,
        sceneCount: loaded.scenes.length,
      });

      // Only persist the original once the split actually worked.
      const prev = db
        .prepare(
          'SELECT narration_audio_path FROM projects WHERE id = ? AND owner_code_id = ?',
        )
        .get(projectId, ownerCodeId) as
        | { narration_audio_path: string | null }
        | undefined;
      deleteEncryptedUploadQuiet(prev?.narration_audio_path);
      const encPath = saveEncryptedUpload(ownerCodeId, req.file.buffer, 'aud');
      db.prepare(
        'UPDATE projects SET narration_audio_path = ?, narration_segments_json = ?, updated_at = ? WHERE id = ? AND owner_code_id = ?',
      ).run(
        encPath,
        JSON.stringify(split.segments),
        new Date().toISOString(),
        projectId,
        ownerCodeId,
      );

      res.json({
        ok: true,
        scenesCount: loaded.scenes.length,
        segmentsDetected: split.segmentsDetected,
        mappedSceneIndices: split.segments.map((s) => s.sceneIndex),
        segments: split.segments.map((s) => ({
          sceneIndex: s.sceneIndex,
          startSec: s.startSec,
          endSec: s.endSec,
          durationSec: s.durationSec,
        })),
      });
    } catch (err) {
      res.status(400).json({
        error:
          err instanceof Error ? err.message : 'تعذر تقسيم تسجيل التعليق على المشاهد.',
      });
    } finally {
      for (const p of [tmpSrc, tmpWav]) {
        try {
          fs.unlinkSync(p);
        } catch {
          // Ignore cleanup error
        }
      }
    }
  },
);

app.delete(
  '/api/projects/:id/narration',
  authenticateMiddleware,
  (req: AuthenticatedRequest, res) => {
    const ownerCodeId = req.principal!.subjectId;
    const projectId = String(req.params.id);
    const row = db
      .prepare(
        'SELECT narration_audio_path FROM projects WHERE id = ? AND owner_code_id = ?',
      )
      .get(projectId, ownerCodeId) as
      | { narration_audio_path: string | null }
      | undefined;
    if (!row) {
      res.status(404).json({ error: 'المشروع غير موجود.' });
      return;
    }
    deleteEncryptedUploadQuiet(row.narration_audio_path);
    const segDir = assertPathInside(
      NARRATIONS_DIR,
      path.join(NARRATIONS_DIR, projectId),
    );
    fs.rmSync(segDir, { recursive: true, force: true });
    db.prepare(
      'UPDATE projects SET narration_audio_path = NULL, narration_segments_json = NULL, updated_at = ? WHERE id = ? AND owner_code_id = ?',
    ).run(new Date().toISOString(), projectId, ownerCodeId);
    res.json({ ok: true });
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
      .prepare(
        'SELECT id, scenes_json, narrator_image_path, narrator_animation_mode FROM projects WHERE id = ? AND owner_code_id = ?',
      )
      .get(projectId, principal.subjectId) as
      | {
          id: string;
          scenes_json: string;
          narrator_image_path: string | null;
          narrator_animation_mode: string | null;
        }
      | undefined;
    if (!project) {
      res.status(404).json({ error: 'المشروع غير موجود.' });
      return;
    }

    // Pre-flight (v1.1.3): a full render with a missing service key is
    // refused HERE with a clear Arabic error — never queued, never
    // charged, never degraded into a fake "successful" video.
    // v1.2.17: preflight WARNINGS (acting mode without a configured
    // acting service) never refuse — they ride along in the response
    // so the UI can show them while the render proceeds with marked
    // per-scene lip-sync fallbacks.
    let warnings: string[] = [];
    if (typeof singleSceneIndex !== 'number') {
      const preflightError = getRenderPreflightError(project);
      if (preflightError) {
        res.status(400).json({ error: preflightError });
        return;
      }
      warnings = getRenderPreflightWarnings(project);
    }

    enqueueProjectRender(projectId, principal.subjectId, singleSceneIndex);
    res.json({ ok: true, message: 'بدأ التجهيز في الخلفية.', warnings });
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

// v1.1.3 download flow: the authenticated UI requests a short-lived
// signed link, then navigates to it. The response carries
// Content-Disposition: attachment, so the Android WebView's
// DownloadListener hands the file to the system DownloadManager
// (visible completion, saved on the device) and the app never
// navigates away — replacing the old blob: URL download that threw
// the owner out of the app.
app.post(
  '/api/projects/:id/download-link',
  authenticateMiddleware,
  (req: AuthenticatedRequest, res) => {
    const row = db
      .prepare(
        'SELECT output_video_path FROM projects WHERE id = ? AND owner_code_id = ?',
      )
      .get(String(req.params.id), req.principal!.subjectId) as
      | { output_video_path: string | null }
      | undefined;

    if (!row?.output_video_path || !fs.existsSync(row.output_video_path)) {
      res.status(404).json({ error: 'ملف الفيديو غير متاح بعد.' });
      return;
    }

    const token = signVideoDownloadToken(
      String(req.params.id),
      req.principal!.subjectId,
    );
    res.json({
      url: `/api/projects/${req.params.id}/video-file?dt=${encodeURIComponent(token)}`,
    });
  },
);

app.get('/api/projects/:id/video-file', (req, res) => {
  const projectId = String(req.params.id);
  const subjectId = verifyVideoDownloadToken(
    String(req.query.dt || ''),
    projectId,
  );
  if (!subjectId) {
    res
      .status(401)
      .json({ error: 'رابط التحميل منتهي أو غير صالح — أعد طلب التحميل من داخل التطبيق.' });
    return;
  }

  const row = db
    .prepare(
      'SELECT output_video_path FROM projects WHERE id = ? AND owner_code_id = ?',
    )
    .get(projectId, subjectId) as
    | { output_video_path: string | null }
    | undefined;

  if (!row?.output_video_path || !fs.existsSync(row.output_video_path)) {
    res.status(404).json({ error: 'ملف الفيديو غير متاح بعد.' });
    return;
  }

  const safePath = assertPathInside(RENDERS_DIR, row.output_video_path);
  res.download(safePath, `DreamVideoAI_${projectId}.mp4`);
});

// ======================= PARTIAL VIDEO (completed scenes so far) =======================
// Owner request (v1.2.14): never trap the owner behind a full render
// again — at any moment, the scenes already rendered can be assembled
// into one watchable MP4 (narrator voice + visuals; burned captions
// and background music are added only in the final assembly) and
// downloaded immediately, even while production is still running.
const runFileAsync = promisify(execFile);

app.post(
  '/api/projects/:id/partial-video-link',
  authenticateMiddleware,
  async (req: AuthenticatedRequest, res) => {
    const projectId = String(req.params.id);
    const row = db
      .prepare('SELECT id FROM projects WHERE id = ? AND owner_code_id = ?')
      .get(projectId, req.principal!.subjectId) as { id: string } | undefined;
    if (!row) {
      res.status(404).json({ error: 'المشروع غير موجود.' });
      return;
    }
    try {
      const projectDir = assertPathInside(
        RENDERS_DIR,
        path.join(RENDERS_DIR, projectId),
      );
      const sceneFiles = (
        fs.existsSync(projectDir) ? fs.readdirSync(projectDir) : []
      )
        .map((name) => {
          const m = /^scene_(\d+)\.mp4$/.exec(name);
          return m ? { name, index: Number(m[1]) } : null;
        })
        .filter((x): x is { name: string; index: number } => x !== null)
        .sort((a, b) => a.index - b.index)
        .map((x) => path.join(projectDir, x.name))
        .filter((p) => fs.statSync(p).size > 0);
      if (sceneFiles.length === 0) {
        res.status(404).json({ error: 'لا توجد مشاهد مكتملة بعد.' });
        return;
      }
      const partialPath = path.join(projectDir, 'partial.mp4');
      const newestSceneMtime = Math.max(
        ...sceneFiles.map((p) => fs.statSync(p).mtimeMs),
      );
      const needsBuild =
        !fs.existsSync(partialPath) ||
        fs.statSync(partialPath).mtimeMs < newestSceneMtime;
      if (needsBuild) {
        const listPath = path.join(projectDir, 'partial_concat.txt');
        fs.writeFileSync(
          listPath,
          sceneFiles.map((p) => `file '${p}'`).join('\n'),
          'utf8',
        );
        await runFileAsync(
          'ffmpeg',
          [
            '-y',
            '-f',
            'concat',
            '-safe',
            '0',
            '-i',
            listPath,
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
            '-movflags',
            '+faststart',
            partialPath,
          ],
          { timeout: 900_000, maxBuffer: 16 * 1024 * 1024 },
        );
        const probe = spawnSync(
          'ffprobe',
          [
            '-v',
            'error',
            '-show_entries',
            'format=duration',
            '-of',
            'csv=p=0',
            partialPath,
          ],
          { encoding: 'utf8' },
        );
        const duration = Number.parseFloat(String(probe.stdout || '').trim());
        if (!Number.isFinite(duration) || duration <= 0) {
          fs.rmSync(partialPath, { force: true });
          res.status(500).json({ error: 'تعذر تجميع المشاهد المكتملة.' });
          return;
        }
      }
      const token = signVideoDownloadToken(
        projectId,
        req.principal!.subjectId,
      );
      res.json({
        url: `/api/projects/${projectId}/partial-file?dt=${encodeURIComponent(token)}`,
        scenes: sceneFiles.length,
      });
    } catch {
      res.status(500).json({ error: 'تعذر تجميع المشاهد المكتملة.' });
    }
  },
);

app.get('/api/projects/:id/partial-file', (req, res) => {
  const projectId = String(req.params.id);
  const subjectId = verifyVideoDownloadToken(
    String(req.query.dt || ''),
    projectId,
  );
  if (!subjectId) {
    res
      .status(401)
      .json({ error: 'رابط التحميل منتهي أو غير صالح — أعد طلب التحميل من داخل التطبيق.' });
    return;
  }
  const row = db
    .prepare('SELECT id FROM projects WHERE id = ? AND owner_code_id = ?')
    .get(projectId, subjectId) as { id: string } | undefined;
  if (!row) {
    res.status(404).json({ error: 'المشروع غير موجود.' });
    return;
  }
  const partialPath = assertPathInside(
    RENDERS_DIR,
    path.join(RENDERS_DIR, projectId, 'partial.mp4'),
  );
  if (!fs.existsSync(partialPath)) {
    res.status(404).json({ error: 'ملف الفيديو الجزئي غير متاح بعد.' });
    return;
  }
  res.download(partialPath, `DreamVideoAI_${projectId}_partial.mp4`);
});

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
