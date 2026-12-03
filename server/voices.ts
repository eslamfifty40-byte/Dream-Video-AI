import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { decryptBuffer, encryptBuffer } from './crypto.ts';
import { assertPathInside, db, VOICES_DIR } from './db.ts';

export interface BuiltinVoice {
  id: string;
  name: string;
  roleLabel: string;
  category: 'رجل' | 'ست' | 'طفل' | 'راوي' | 'رعب';
  description: string;
  prebuiltVoice: 'Puck' | 'Charon' | 'Kore' | 'Fenrir' | 'Zephyr';
  styleBase: string;
  pitchFactor: number;
  avatarTheme: string;
  gender: 'male' | 'female' | 'child';
}

export const BUILTIN_VOICES: BuiltinVoice[] = [
  {
    id: 'salma',
    name: 'سلمى',
    roleLabel: 'صوت بنت شابة',
    category: 'ست',
    description: 'لهجة مصرية شبابية دافئة وحيوية مناسبة للقصص اليومية والريلز',
    prebuiltVoice: 'Kore',
    styleBase:
      'Young Egyptian woman speaking natural colloquial Egyptian Arabic (عامية مصرية قاهرية), warm, expressive, clear articulation.',
    pitchFactor: 1.04,
    avatarTheme: 'from-purple-600 to-fuchsia-500',
    gender: 'female',
  },
  {
    id: 'amina',
    name: 'الحاجة أمينة',
    roleLabel: 'صوت ست كبيرة',
    category: 'ست',
    description: 'نبرة دافئة وحكيمة بلهجة مصرية أصيلة للحكايات الشعبية والدراما',
    prebuiltVoice: 'Zephyr',
    styleBase:
      'Wise elderly Egyptian grandmother speaking warm colloquial Egyptian Arabic, gentle, comforting, authentic storytelling cadence.',
    pitchFactor: 0.92,
    avatarTheme: 'from-amber-600 to-yellow-500',
    gender: 'female',
  },
  {
    id: 'karim',
    name: 'كريم',
    roleLabel: 'صوت راجل شاب',
    category: 'رجل',
    description: 'صوت شاب مصري واثق وحماسي للقصص المشوقة والمحتوى التفاعلي',
    prebuiltVoice: 'Puck',
    styleBase:
      'Confident young Egyptian man speaking crisp colloquial Egyptian Arabic, energetic, natural street-smart cadence.',
    pitchFactor: 0.98,
    avatarTheme: 'from-violet-600 to-indigo-500',
    gender: 'male',
  },
  {
    id: 'saber',
    name: 'عم صابر',
    roleLabel: 'صوت راجل كبير (عجوز)',
    category: 'رجل',
    description: 'صوت وقور وعميق لرواية الأسرار والحكايات التاريخية والرعب',
    prebuiltVoice: 'Charon',
    styleBase:
      'Elderly Egyptian man with a deep, gravelly, wise voice speaking colloquial Egyptian Arabic, dramatic pauses and gravitas.',
    pitchFactor: 0.86,
    avatarTheme: 'from-stone-600 to-amber-700',
    gender: 'male',
  },
  {
    id: 'youssef',
    name: 'يوسف',
    roleLabel: 'صوت طفل صغير (ولد)',
    category: 'طفل',
    description: 'صوت طفل مصري شقي وبريء للقصص العائلية والخيال',
    prebuiltVoice: 'Puck',
    styleBase:
      'Playful 8-year-old Egyptian boy speaking cheerful colloquial Egyptian Arabic, bright youthful innocence and curiosity.',
    pitchFactor: 1.24,
    avatarTheme: 'from-cyan-500 to-purple-500',
    gender: 'child',
  },
  {
    id: 'lina',
    name: 'لينا',
    roleLabel: 'صوت طفلة صغيرة (بنت)',
    category: 'طفل',
    description: 'صوت طفلة مصرية لطيفة وعفوية للمشاهد المؤثرة والخيالية',
    prebuiltVoice: 'Kore',
    styleBase:
      'Sweet 7-year-old Egyptian girl speaking innocent colloquial Egyptian Arabic, soft bright tone.',
    pitchFactor: 1.28,
    avatarTheme: 'from-pink-500 to-amber-400',
    gender: 'child',
  },
  {
    id: 'tarek',
    name: 'الأستاذ طارق',
    roleLabel: 'صوت راوي قصص',
    category: 'راوي',
    description: 'راوي محترف بصوت إذاعي سينمائي يجذب المشاهد من أول ثانية',
    prebuiltVoice: 'Fenrir',
    styleBase:
      'Master Egyptian cinematic storyteller speaking rich colloquial Egyptian Arabic, gripping suspense, controlled dramatic rhythm.',
    pitchFactor: 0.94,
    avatarTheme: 'from-purple-700 to-amber-500',
    gender: 'male',
  },
];

export type VoiceTone =
  | 'هادي'
  | 'رعب'
  | 'حماسي'
  | 'حزين'
  | 'بيهمس'
  | 'بيضحك'
  | 'بيصرخ';

export const VOICE_TONES: VoiceTone[] = [
  'هادي',
  'رعب',
  'حماسي',
  'حزين',
  'بيهمس',
  'بيضحك',
  'بيصرخ',
];

export function getToneDirective(tone: string): {
  style: string;
  tagPrefix: string;
  pitchAdjust: number;
  tempoAdjust: number;
} {
  switch (tone) {
    case 'رعب':
      return {
        style: 'spine-chilling eerie horror tone, trembling tension, slow ominous pauses',
        tagPrefix: '<gasp> ',
        pitchAdjust: 0.94,
        tempoAdjust: 0.92,
      };
    case 'حماسي':
      return {
        style: 'high energy excited passionate tone, fast punchy delivery',
        tagPrefix: '',
        pitchAdjust: 1.04,
        tempoAdjust: 1.08,
      };
    case 'حزين':
      return {
        style: 'deeply emotional sorrowful heartbroken tone, soft trembling breath',
        tagPrefix: '<breath> ',
        pitchAdjust: 0.96,
        tempoAdjust: 0.9,
      };
    case 'بيهمس':
      return {
        style: 'intimate secretive quiet whisper, close to microphone, hushed suspense',
        tagPrefix: '<breath> ',
        pitchAdjust: 0.99,
        tempoAdjust: 0.94,
      };
    case 'بيضحك':
      return {
        style: 'joyful laughing amused cheerful delivery with warm chuckle',
        tagPrefix: '<laugh> ',
        pitchAdjust: 1.06,
        tempoAdjust: 1.05,
      };
    case 'بيصرخ':
      return {
        style: 'intense urgent shouting panic outburst, loud dramatic projection',
        tagPrefix: '<gasp> ',
        pitchAdjust: 1.09,
        tempoAdjust: 1.1,
      };
    case 'هادي':
    default:
      return {
        style: 'calm relaxed reassuring natural conversational tone',
        tagPrefix: '',
        pitchAdjust: 1.0,
        tempoAdjust: 1.0,
      };
  }
}

export interface CustomVoiceRecord {
  id: string;
  ownerCodeId: string;
  name: string;
  category: string;
  mimeType: string;
  durationSec: number;
  voiceProfile: {
    prebuiltVoice: 'Puck' | 'Charon' | 'Kore' | 'Fenrir' | 'Zephyr';
    pitchFactor: number;
    styleDescription: string;
    timbreNotes: string;
  };
  createdAt: string;
}

export function listUserCustomVoices(ownerCodeId: string): CustomVoiceRecord[] {
  const rows = db
    .prepare(
      `SELECT id, owner_code_id, name, category, mime_type, duration_sec, voice_profile_json, created_at
       FROM custom_voices WHERE owner_code_id = ? ORDER BY created_at DESC`,
    )
    .all(ownerCodeId) as Array<{
    id: string;
    owner_code_id: string;
    name: string;
    category: string;
    mime_type: string;
    duration_sec: number;
    voice_profile_json: string;
    created_at: string;
  }>;

  return rows.map((r) => ({
    id: r.id,
    ownerCodeId: r.owner_code_id,
    name: r.name,
    category: r.category,
    mimeType: r.mime_type,
    durationSec: r.duration_sec,
    voiceProfile: JSON.parse(r.voice_profile_json),
    createdAt: r.created_at,
  }));
}

export function saveEncryptedCustomVoice(params: {
  ownerCodeId: string;
  name: string;
  category: string;
  rawBuffer: Buffer;
  mimeType: string;
  durationSec: number;
  voiceProfile: CustomVoiceRecord['voiceProfile'];
}): CustomVoiceRecord {
  const id = `cv_${crypto.randomUUID()}`;
  const filePath = assertPathInside(VOICES_DIR, path.join(VOICES_DIR, `${id}.enc`));
  const encrypted = encryptBuffer(params.rawBuffer);
  fs.writeFileSync(filePath, encrypted);

  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO custom_voices (id, owner_code_id, name, category, encrypted_file_path, mime_type, duration_sec, voice_profile_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    params.ownerCodeId,
    params.name.trim(),
    params.category,
    filePath,
    params.mimeType,
    params.durationSec,
    JSON.stringify(params.voiceProfile),
    now,
  );

  return {
    id,
    ownerCodeId: params.ownerCodeId,
    name: params.name.trim(),
    category: params.category,
    mimeType: params.mimeType,
    durationSec: params.durationSec,
    voiceProfile: params.voiceProfile,
    createdAt: now,
  };
}

export function getCustomVoiceDecryptedAudio(
  voiceId: string,
  ownerCodeId: string,
): { buffer: Buffer; mimeType: string; record: CustomVoiceRecord } | null {
  const row = db
    .prepare('SELECT * FROM custom_voices WHERE id = ? AND owner_code_id = ?')
    .get(voiceId, ownerCodeId) as
    | {
        id: string;
        owner_code_id: string;
        name: string;
        category: string;
        encrypted_file_path: string;
        mime_type: string;
        duration_sec: number;
        voice_profile_json: string;
        created_at: string;
      }
    | undefined;

  if (!row) return null;
  const safePath = assertPathInside(VOICES_DIR, row.encrypted_file_path);
  if (!fs.existsSync(safePath)) return null;
  const decrypted = decryptBuffer(fs.readFileSync(safePath));
  return {
    buffer: decrypted,
    mimeType: row.mime_type,
    record: {
      id: row.id,
      ownerCodeId: row.owner_code_id,
      name: row.name,
      category: row.category,
      mimeType: row.mime_type,
      durationSec: row.duration_sec,
      voiceProfile: JSON.parse(row.voice_profile_json),
      createdAt: row.created_at,
    },
  };
}

export function renameCustomVoice(
  voiceId: string,
  ownerCodeId: string,
  newName: string,
): boolean {
  const result = db
    .prepare('UPDATE custom_voices SET name = ? WHERE id = ? AND owner_code_id = ?')
    .run(newName.trim(), voiceId, ownerCodeId);
  return result.changes > 0;
}

export function deleteCustomVoice(voiceId: string, ownerCodeId: string): boolean {
  const row = db
    .prepare(
      'SELECT encrypted_file_path FROM custom_voices WHERE id = ? AND owner_code_id = ?',
    )
    .get(voiceId, ownerCodeId) as { encrypted_file_path: string } | undefined;
  if (!row) return false;
  const safePath = assertPathInside(VOICES_DIR, row.encrypted_file_path);
  if (fs.existsSync(safePath)) {
    fs.unlinkSync(safePath);
  }
  db.prepare('DELETE FROM custom_voices WHERE id = ? AND owner_code_id = ?').run(
    voiceId,
    ownerCodeId,
  );
  return true;
}
