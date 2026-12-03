/**
 * LIVE end-to-end self-test for Dream Video AI (v1.2.0).
 *
 * Run it INSIDE the codespace (where the owner's real saved keys and
 * project data live), from the project root, WITH THE SAME ENVIRONMENT
 * AS THE RUNNING SERVER PROCESS:
 *
 *     cd /workspaces/Dream-Video-AI
 *     set -a; . ./.env; set +a
 *     bun run scripts/e2e-live-test.ts
 *
 * Why the environment matters: the vault entries were encrypted by the
 * server process with the passphrase IT runs with — ENCRYPTION_KEY,
 * else JWT_SECRET, else a hostname:CWD fallback (server/crypto.ts). A
 * bare `bun run` in a fresh terminal does NOT inherit the server
 * process's env, so every entry then fails decryption inside
 * initServiceKeys() (which skips undecryptable entries silently) and
 * the whole run tests an EMPTY store while the presence check still
 * says "present". CWD matters too: dotenv, the vault path and the
 * crypto fallback all resolve from it — always run from the project
 * root, with the project env loaded exactly as above. If the server
 * was launched with an ENCRYPTION_KEY beyond what .env carries, export
 * that same value in this shell first. Stage 0 detects the mismatch
 * and exits with a BOOTSTRAP diagnostic instead of running the stages.
 *
 * It uses the server's OWN modules and encrypted key vault
 * (initServiceKeys — the same loader server.ts uses at startup), so no
 * HTTP auth and no admin passcode are involved, and no key value is
 * ever printed. Each stage prints exactly one summary line:
 *
 *     STAGE n: PASS|FAIL|SKIPPED — details
 *
 * and the process exits 1 when any stage FAILs (SKIPPED never fails).
 *
 *   STAGE 1  scene generation (chunked) for a 60s Egyptian horror story
 *   STAGE 2  real TTS speech for scene 1 (RMS must be above silence)
 *   STAGE 3  B-Roll image → production motion clip (SSIM must show motion)
 *   STAGE 4  narrator animation via the free HF SadTalker path
 *            (SKIPPED_NO_HF_TOKEN when no HF token is saved)
 *   STAGE 5  assemble a short final MP4 and ffprobe-verify it
 *
 * Test artifacts are kept under data/renders/e2e-live-test/<timestamp>/
 * as evidence; nothing is deleted.
 */
import 'dotenv/config';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

import {
  computeMinAcceptableScenes,
  computeTargetSceneCount,
  generateFullLengthScenes,
  probeMediaDurationSec,
  synthesizeEgyptianSpeechWav,
  type FaceLockProfile,
  type GeneratedScene,
} from '../server/aiEngine.ts';
import { db, RENDERS_DIR } from '../server/db.ts';
import {
  initServiceKeys,
  SERVICE_KEY_NAMES,
  serviceKeyStatus,
  serviceKeysFilePath,
  type ServiceKeyName,
} from '../server/serviceKeys.ts';
import {
  animateNarratorWithFreeHfSpaces,
  createMouthAndBlinkOverlays,
  getResolutionDimensions,
  loadDecryptedUpload,
  renderSingleSceneClip,
} from '../server/videoPipeline.ts';

const execFileAsync = promisify(execFile);

type StageStatus = 'PASS' | 'FAIL' | 'SKIPPED';
const results: Array<{ stage: number; status: StageStatus; details: string }> = [];

function report(stage: number, status: StageStatus, details: string): void {
  results.push({ stage, status, details });
  console.log(`STAGE ${stage}: ${status} — ${details}`);
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function probeFile(
  filePath: string,
): Promise<{ durationSec: number | null; hasAudio: boolean; hasVideo: boolean }> {
  try {
    const { stdout } = await execFileAsync('ffprobe', [
      '-v',
      'error',
      '-show_entries',
      'format=duration:stream=codec_type',
      '-of',
      'json',
      filePath,
    ]);
    const parsed = JSON.parse(stdout) as {
      format?: { duration?: string };
      streams?: Array<{ codec_type?: string }>;
    };
    const dur = parseFloat(parsed.format?.duration || '');
    return {
      durationSec: Number.isFinite(dur) && dur > 0 ? dur : null,
      hasAudio: (parsed.streams || []).some((s) => s.codec_type === 'audio'),
      hasVideo: (parsed.streams || []).some((s) => s.codec_type === 'video'),
    };
  } catch {
    return { durationSec: null, hasAudio: false, hasVideo: false };
  }
}

/** RMS level of a WAV (0 = digital silence). Real speech sits well above 0.01. */
async function wavRmsLevel(filePath: string): Promise<number> {
  const { stdout } = await execFileAsync(
    'ffmpeg',
    ['-v', 'error', '-i', filePath, '-ac', '1', '-ar', '24000', '-f', 's16le', '-'],
    { maxBuffer: 128 * 1024 * 1024, encoding: 'buffer' } as never,
  );
  const buf = stdout as unknown as Buffer;
  const samples = Math.floor(buf.length / 2);
  if (samples === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples; i++) {
    const v = buf.readInt16LE(i * 2) / 32768;
    sum += v * v;
  }
  return Math.sqrt(sum / samples);
}

/** SSIM between the frames at 20% and 80% of a clip (1.0 = identical frames). */
async function frameSsim(
  clipPath: string,
  durationSec: number,
  dir: string,
): Promise<number | null> {
  if (durationSec < 2) return null;
  const frameA = path.join(dir, 'ssim_a.png');
  const frameB = path.join(dir, 'ssim_b.png');
  for (const [at, out] of [
    [durationSec * 0.2, frameA],
    [durationSec * 0.8, frameB],
  ] as Array<[number, string]>) {
    await execFileAsync('ffmpeg', [
      '-y',
      '-ss',
      at.toFixed(2),
      '-i',
      clipPath,
      '-frames:v',
      '1',
      out,
    ]);
  }
  const { stderr } = await execFileAsync('ffmpeg', [
    '-i',
    frameA,
    '-i',
    frameB,
    '-filter_complex',
    'ssim',
    '-f',
    'null',
    '-',
  ]);
  const match = /All:([0-9.]+)/.exec(stderr || '');
  return match ? Number.parseFloat(match[1]) : null;
}

const DEFAULT_FACE_LOCK: FaceLockProfile = {
  identityHash: 'e2e-default',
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

async function main(): Promise<void> {
  // Load the owner's saved keys exactly like the server does at boot:
  // `import 'dotenv/config'` above is server.ts's first line, and this
  // initServiceKeys() call is its startup step — same modules, same order.
  initServiceKeys();
  const keys = serviceKeyStatus();
  console.log(
    `[e2e] saved keys present: ${Object.entries(keys)
      .map(([k, v]) => `${k}=${v ? 'yes' : 'no'}`)
      .join(', ')}`,
  );

  // ---------- STAGE 0: runtime key check (the pipeline's own view) ----------
  // serviceKeyStatus() only proves an ENCRYPTED BLOB exists on disk — it
  // is true even when decryption failed. The pipeline never reads the
  // vault file: its getters read process.env at call time
  // (server/aiEngine.ts createGeminiClient + the TTS chain,
  // server/videoPipeline.ts animator chain, and stage 4 below). So check
  // THAT view. A store-present / runtime-empty key means initServiceKeys()
  // could not decrypt the entry in THIS process — this shell's
  // ENCRYPTION_KEY / JWT_SECRET (or CWD, feeding the hostname:cwd
  // fallback secret in server/crypto.ts) differs from the server
  // process's that encrypted the vault. Fail loudly instead of running
  // five stages against an empty store.
  const runtimeKeys = {} as Record<ServiceKeyName, boolean>;
  for (const name of SERVICE_KEY_NAMES) {
    runtimeKeys[name] = Boolean(process.env[name]?.trim());
  }
  console.log(
    `[e2e] RUNTIME KEYS: ${SERVICE_KEY_NAMES.map(
      (name) => `${name}=${runtimeKeys[name] ? 'ok' : 'missing'}`,
    ).join(' ')}`,
  );
  const mismatched = SERVICE_KEY_NAMES.filter(
    (name) => keys[name] && !runtimeKeys[name],
  );
  if (mismatched.length > 0) {
    const storePath = serviceKeysFilePath();
    for (const name of mismatched) {
      console.log(
        `[e2e] KEY LOAD MISMATCH: ${name} is present in the vault (${storePath}) but the pipeline runtime getter (process.env) sees it EMPTY — the entry did not decrypt in this process`,
      );
    }
    console.log(
      `[e2e] bootstrap env: ENCRYPTION_KEY=${process.env.ENCRYPTION_KEY?.trim() ? 'set' : 'UNSET'}, JWT_SECRET=${process.env.JWT_SECRET?.trim() ? 'set' : 'UNSET'}, cwd=${process.cwd()}, .env at cwd=${fs.existsSync(path.join(process.cwd(), '.env')) ? 'found' : 'missing'}, keys file=${storePath}`,
    );
    if (mismatched.includes('GEMINI_API_KEY') || mismatched.includes('HF_TOKEN')) {
      const passphraseSet = Boolean(
        process.env.ENCRYPTION_KEY?.trim() || process.env.JWT_SECRET?.trim(),
      );
      console.error(
        passphraseSet
          ? '[e2e] BOOTSTRAP: ENCRYPTION_KEY/JWT_SECRET is set in this shell but does NOT match the passphrase the running server encrypted the vault with — re-run with the server process\u2019s environment (see the header of this script) instead of a bare `bun run`'
          : '[e2e] BOOTSTRAP: ENCRYPTION_KEY env missing in this shell (JWT_SECRET too) — the vault was encrypted by the server process with its own env; run via the documented command in the header of this script instead of a bare `bun run`',
      );
      process.exit(1);
    }
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const workDir = path.join(RENDERS_DIR, 'e2e-live-test', stamp);
  fs.mkdirSync(workDir, { recursive: true });
  console.log(`[e2e] artifacts dir: ${workDir}`);

  const dims = getResolutionDimensions('9:16', '720p');

  // ---------- STAGE 1: chunked scene generation (60s) ----------
  const STORY_PROMPT =
    'رجل يرث بيت قديم مهجور في حي شعبي بالقاهرة، وفي أول ليلة يسمع صوت طرقات جاية من أوضة مقفولة من سنين، وكل ليلة الطرقات بتقرب أكتر لحد ما الباب يتفتح لوحده في الليلة السابعة';
  const TARGET_SEC = 60;
  let scenes: GeneratedScene[] = [];
  try {
    scenes = await generateFullLengthScenes({
      storyText: STORY_PROMPT,
      genre: 'رعب',
      targetDurationSec: TARGET_SEC,
      defaultVoiceId: 'tarek',
    });
    const target = computeTargetSceneCount(TARGET_SEC);
    const min = computeMinAcceptableScenes(target);
    report(
      1,
      scenes.length >= min ? 'PASS' : 'FAIL',
      `${scenes.length} scenes accumulated for ${TARGET_SEC}s (target ${target}, minimum ${min})`,
    );
  } catch (err) {
    report(1, 'FAIL', `scene generation threw: ${errMsg(err)}`);
  }

  // ---------- STAGE 2: real TTS speech + RMS ----------
  const narrationText =
    scenes[0]?.text ||
    'في قلب الليل، سمع بطلنا صوت طرقات جاية من الأوضة المقفولة اللي محدش قدر يفتحها من سنين طويلة.';
  const narrationTone = scenes[0]?.tone || 'رعب';
  const stage2Wav = path.join(workDir, 'stage2_speech.wav');
  let stage2: { wavPath: string; durationSec: number } | null = null;
  try {
    const tts = await synthesizeEgyptianSpeechWav({
      text: narrationText,
      voiceId: 'tarek',
      tone: narrationTone,
      ownerCodeId: 'e2e-live-test',
      outputWavPath: stage2Wav,
    });
    const rms = await wavRmsLevel(stage2Wav);
    const dur = await probeMediaDurationSec(stage2Wav);
    const isRealSpeech = tts.provider !== 'local-cadence-fallback';
    const ok = isRealSpeech && rms > 0.008;
    stage2 = { wavPath: stage2Wav, durationSec: dur };
    report(
      2,
      ok ? 'PASS' : 'FAIL',
      `provider=${tts.provider}, duration=${dur.toFixed(2)}s, RMS=${rms.toFixed(4)} (silence threshold 0.008${isRealSpeech ? '' : '; local hum fallback does not count as speech'})`,
    );
  } catch (err) {
    report(2, 'FAIL', `TTS threw: ${errMsg(err)}`);
  }

  // ---------- STAGE 3: B-Roll image → production motion clip ----------
  const stage3Dir = path.join(workDir, 'stage3');
  fs.mkdirSync(stage3Dir, { recursive: true });
  const brollScene: GeneratedScene = {
    id: 'e2e_broll',
    order: 0,
    type: 'broll',
    text: 'الكاميرا بتقرب ببطء من باب الأوضة المقفولة، والضلمة حوالين الباب بتزيد، وصوت الطرقات بيعلو واحدة واحدة.',
    tone: 'رعب',
    voiceId: 'tarek',
    visualPrompt:
      'باب خشبي قديم مقفول في بيت مهجور مظلم، إضاءة شمعة مرتعشة، أجواء رعب سينمائية',
    durationSec: 6,
    status: 'pending',
  };
  let stage3Clip: string | null = null;
  try {
    const rendered = await renderSingleSceneClip({
      projectId: 'e2e-live-test',
      ownerCodeId: 'e2e-live-test',
      scene: brollScene,
      sceneIndex: 0,
      projectDir: stage3Dir,
      narratorPortraitPath: null,
      narratorBuffer: null,
      faceLock: DEFAULT_FACE_LOCK,
      genre: 'رعب',
      aspectRatio: '9:16',
      dims,
      overlays: null,
    });
    stage3Clip = rendered.sceneMp4Path;
    const ssim = await frameSsim(
      rendered.sceneMp4Path,
      rendered.actualDurationSec,
      stage3Dir,
    );
    const ok = ssim !== null && ssim < 0.999;
    report(
      3,
      ok ? 'PASS' : 'FAIL',
      `clip=${path.basename(rendered.sceneMp4Path)}, duration=${rendered.actualDurationSec.toFixed(2)}s, SSIM(20%,80%)=${ssim === null ? 'n/a' : ssim.toFixed(4)} (must be < 0.999), provider=${rendered.provider}`,
    );
  } catch (err) {
    report(3, 'FAIL', `B-Roll clip render threw: ${errMsg(err)}`);
  }

  // ---------- STAGE 4: narrator animation (HF SadTalker path) ----------
  const stage4Dir = path.join(workDir, 'stage4');
  fs.mkdirSync(stage4Dir, { recursive: true });
  let stage4Clip: string | null = null;
  const hfToken = process.env.HF_TOKEN?.trim();
  const replicateToken = process.env.REPLICATE_API_TOKEN?.trim();
  const narratorProject = db
    .prepare(
      `SELECT narrator_image_path, face_lock_json FROM projects
       WHERE narrator_image_path IS NOT NULL
       ORDER BY updated_at DESC LIMIT 1`,
    )
    .get() as
    | { narrator_image_path: string | null; face_lock_json: string | null }
    | undefined;
  const narratorPhotoPath =
    narratorProject?.narrator_image_path &&
    fs.existsSync(narratorProject.narrator_image_path)
      ? narratorProject.narrator_image_path
      : null;

  if (!hfToken && !replicateToken) {
    report(
      4,
      'SKIPPED',
      'ANIMATOR: SKIPPED_NO_HF_TOKEN (no Replicate token either)',
    );
  } else if (!narratorPhotoPath) {
    report(
      4,
      'SKIPPED',
      'ANIMATOR: SKIPPED_NO_NARRATOR_PHOTO — no project with a saved narrator photo exists yet',
    );
  } else if (!stage2) {
    report(4, 'SKIPPED', 'ANIMATOR: SKIPPED_NO_STAGE2_AUDIO — stage 2 failed');
  } else if (hfToken) {
    // The free path, exercised directly with the stage-2 audio.
    try {
      const photoBuffer = loadDecryptedUpload(narratorPhotoPath);
      const animated = await animateNarratorWithFreeHfSpaces({
        token: hfToken,
        imageBuffer: photoBuffer,
        audioBuffer: fs.readFileSync(stage2.wavPath),
        targetDur: stage2.durationSec,
      });
      if (!animated) {
        report(
          4,
          'FAIL',
          'ANIMATOR: HF Spaces returned no video (see the [provider-error] lines above for the upstream reason)',
        );
      } else {
        const outPath = path.join(workDir, 'stage4_narrator.mp4');
        fs.writeFileSync(outPath, animated.videoBuffer);
        const probe = await probeFile(outPath);
        stage4Clip = outPath;
        report(
          4,
          probe.durationSec !== null && probe.hasVideo ? 'PASS' : 'FAIL',
          `ANIMATOR: provider=${animated.tag}, file=${outPath}, duration=${probe.durationSec?.toFixed(2) ?? 'n/a'}s`,
        );
      }
    } catch (err) {
      report(4, 'FAIL', `ANIMATOR: HF path threw: ${errMsg(err)}`);
    }
  } else {
    // HF absent — Replicate is the ONLY animation path. Exercise the
    // real production chain (renderSingleSceneClip) so a credit-less
    // account surfaces its HTTP 402 distinctly instead of a guess.
    try {
      const photoBuffer = loadDecryptedUpload(narratorPhotoPath);
      const faceLock: FaceLockProfile = narratorProject?.face_lock_json
        ? (JSON.parse(narratorProject.face_lock_json) as FaceLockProfile)
        : DEFAULT_FACE_LOCK;
      const rawPortrait = path.join(stage4Dir, 'narrator_locked_raw.png');
      const scaledPortrait = path.join(stage4Dir, 'narrator_locked_scaled.png');
      fs.writeFileSync(rawPortrait, photoBuffer);
      await execFileAsync('ffmpeg', [
        '-y',
        '-i',
        rawPortrait,
        '-vf',
        `scale=${dims.w}:${dims.h}:force_original_aspect_ratio=increase,crop=${dims.w}:${dims.h}`,
        scaledPortrait,
      ]);
      const overlays = await createMouthAndBlinkOverlays({
        workDir: stage4Dir,
        width: dims.w,
        height: dims.h,
        faceLock,
        skinToneHex: faceLock.skinToneHex,
      });
      const narratorScene: GeneratedScene = {
        id: 'e2e_narrator',
        order: 0,
        type: 'narrator',
        text: narrationText,
        tone: narrationTone,
        voiceId: 'tarek',
        visualPrompt: 'الراوي يحكي أمام الكاميرا بتعبيرات وجه مرعبة',
        durationSec: 8,
        status: 'pending',
      };
      const rendered = await renderSingleSceneClip({
        projectId: 'e2e-live-test',
        ownerCodeId: 'e2e-live-test',
        scene: narratorScene,
        sceneIndex: 0,
        projectDir: stage4Dir,
        narratorPortraitPath: scaledPortrait,
        narratorBuffer: photoBuffer,
        faceLock,
        genre: 'رعب',
        aspectRatio: '9:16',
        dims,
        overlays,
      });
      stage4Clip = rendered.sceneMp4Path;
      report(
        4,
        'PASS',
        `ANIMATOR: provider=${rendered.provider}, file=${rendered.sceneMp4Path}, duration=${rendered.actualDurationSec.toFixed(2)}s`,
      );
    } catch (err) {
      const message = errMsg(err);
      if (/402/.test(message)) {
        report(
          4,
          'FAIL',
          'ANIMATOR: REPLICATE_402_NO_CREDIT — Replicate is the only animation path (no HF_TOKEN saved) and it returned HTTP 402: the account has no credit',
        );
      } else {
        report(4, 'FAIL', `ANIMATOR: production narrator render threw: ${message}`);
      }
    }
  }

  // ---------- STAGE 5: assemble + verify a short final MP4 ----------
  if (!stage3Clip || !stage2) {
    report(5, 'SKIPPED', 'needs the stage-3 clip and the stage-2 audio');
  } else {
    try {
      // Segment A: the stage-3 B-Roll visuals carrying the stage-2 narration.
      const segA = path.join(workDir, 'final_seg_a.mp4');
      await execFileAsync('ffmpeg', [
        '-y',
        '-i',
        stage3Clip,
        '-i',
        stage2.wavPath,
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
        segA,
      ]);
      const segments: string[] = [segA];

      // Segment B (optional): the stage-4 narrator video, normalized.
      if (stage4Clip) {
        const segB = path.join(workDir, 'final_seg_b.mp4');
        const probe4 = await probeFile(stage4Clip);
        const args = ['-y', '-i', stage4Clip];
        if (!probe4.hasAudio) args.push('-i', stage2.wavPath);
        args.push(
          '-vf',
          `scale=${dims.w}:${dims.h}:force_original_aspect_ratio=increase,crop=${dims.w}:${dims.h},fps=25,format=yuv420p`,
          '-map',
          '0:v',
          '-map',
          probe4.hasAudio ? '0:a' : '1:a',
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
          segB,
        );
        await execFileAsync('ffmpeg', args);
        segments.push(segB);
      }

      let planSec = 0;
      for (const seg of segments) {
        planSec += (await probeFile(seg)).durationSec ?? 0;
      }

      const listPath = path.join(workDir, 'final_concat.txt');
      fs.writeFileSync(
        listPath,
        segments.map((s) => `file '${s.replace(/'/g, "'\\''")}'`).join('\n'),
        'utf8',
      );
      const finalPath = path.join(workDir, 'final.mp4');
      await execFileAsync('ffmpeg', [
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
        '128k',
        finalPath,
      ]);
      const probe = await probeFile(finalPath);
      const tolerance = Math.max(1.5, planSec * 0.15);
      const durationOk =
        probe.durationSec !== null &&
        Math.abs(probe.durationSec - planSec) <= tolerance;
      const ok = durationOk && probe.hasAudio;
      report(
        5,
        ok ? 'PASS' : 'FAIL',
        `final=${finalPath}, duration=${probe.durationSec?.toFixed(2) ?? 'n/a'}s vs plan=${planSec.toFixed(2)}s (tolerance ±${tolerance.toFixed(2)}s), audio stream=${probe.hasAudio ? 'present' : 'MISSING'}, segments=${segments.length}`,
      );
    } catch (err) {
      report(5, 'FAIL', `assembly threw: ${errMsg(err)}`);
    }
  }

  const passed = results.filter((r) => r.status === 'PASS').length;
  const failed = results.filter((r) => r.status === 'FAIL').length;
  const skipped = results.filter((r) => r.status === 'SKIPPED').length;
  console.log(
    `SUMMARY: ${passed} PASS, ${failed} FAIL, ${skipped} SKIPPED — artifacts in ${workDir}`,
  );
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(`[e2e] fatal: ${errMsg(err)}`);
  process.exit(1);
});
