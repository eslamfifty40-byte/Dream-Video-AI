export type VoiceTone =
  | 'هادي'
  | 'رعب'
  | 'حماسي'
  | 'حزين'
  | 'بيهمس'
  | 'بيضحك'
  | 'بيصرخ';

export interface BuiltinVoice {
  id: string;
  name: string;
  roleLabel: string;
  category: 'رجل' | 'ست' | 'طفل' | 'راوي' | 'رعب';
  description: string;
  avatarTheme: string;
  gender: 'male' | 'female' | 'child';
}

export interface CustomVoice {
  id: string;
  ownerCodeId: string;
  name: string;
  category: string;
  mimeType: string;
  durationSec: number;
  voiceProfile: {
    prebuiltVoice: string;
    pitchFactor: number;
    styleDescription: string;
    timbreNotes: string;
  };
  createdAt: string;
  /** v1.2.16: 'profile' = بصمة صوتية (تقريب بأصوات المكتبة);
   *  'clone' = استنساخ صوتي حقيقي («صوتي المستنسخ»). */
  kind?: 'profile' | 'clone';
  cloneProvider?: string | null;
  cloneStatus?: 'none' | 'pending' | 'ready' | 'error' | 'not_configured';
  cloneError?: string | null;
}

export interface SceneItem {
  id: string;
  order: number;
  type: 'narrator' | 'broll';
  text: string;
  tone: VoiceTone;
  voiceId: string;
  visualPrompt: string;
  imageUrl?: string;
  durationSec: number;
  status: 'pending' | 'rendering' | 'done' | 'failed';
  usedProvider?: string;
  /** v1.2.17: Arabic reason when this narrator scene fell back from
   *  «التمثيل الكامل» to lip-sync (null/absent when acting succeeded
   *  or was never requested). */
  actingFallbackReason?: string | null;
  /** v1.2.16 (B1): the owner's own recorded clip for this scene —
   *  a server-side encrypted path; its presence means the scene is
   *  narrated by the recording verbatim, not by TTS. */
  customAudioPath?: string | null;
  customAudioName?: string | null;
}

export interface FaceLockProfile {
  identityHash: string;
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

export interface ProjectItem {
  id: string;
  title: string;
  genre: string;
  target_duration_min: number;
  target_duration_sec: number | null;
  aspect_ratio: '9:16' | '16:9' | '1:1';
  resolution: '360p' | '720p' | '1080p';
  captionsEnabled: boolean;
  musicEnabled: boolean;
  story_text: string;
  hasNarratorImage: boolean;
  /** v1.2.17: narrator animation mode — 'lipsync' (classic photo +
   *  lip-sync, default) or 'acting' («التمثيل الكامل»: image-to-video
   *  performance with gestures/expressions + lip-sync pass). */
  narratorAnimationMode: 'lipsync' | 'acting';
  /** v1.2.16 (B2 «تسجيلي أنا»): the project carries the owner's own
   *  full narration recording, silence-split across scenes. */
  hasNarration?: boolean;
  /** Scene indices that received a matched narration segment. */
  narrationSegmentScenes?: number[];
  faceLock: FaceLockProfile | null;
  scenes: SceneItem[];
  status: 'draft' | 'rendering' | 'completed' | 'failed';
  progress: number;
  current_stage: string;
  last_completed_scene_index: number;
  hasOutputVideo: boolean;
  error_message: string | null;
  created_at: string;
  updated_at: string;
}

export interface UserProfile {
  id: string;
  label: string;
  maxCredits: number;
  usedCredits: number;
  remainingCredits: number;
  expiresAt: string | null;
}

export interface NotificationItem {
  id: string;
  title: string;
  message: string;
  type: 'success' | 'error' | 'info';
  is_read: number;
  created_at: string;
}

export interface AdminCodeRow {
  id: string;
  code_prefix: string;
  /** Full activation code (v1.2.10), decrypted server-side for the admin
   *  list so the owner can see/copy it. Null for legacy codes that were
   *  stored hash-only before encrypted storage existed. */
  plain_code?: string | null;
  label: string;
  is_active: number;
  expires_at: string | null;
  max_credits: number;
  used_credits: number;
  device_bound: number;
  device_label: string | null;
  failed_attempts: number;
  locked_until: string | null;
  created_at: string;
  last_login_at: string | null;
}

export interface AuditLogRow {
  id: string;
  event_type: string;
  code_prefix: string | null;
  label: string | null;
  ip_address: string | null;
  device_info: string | null;
  status: string;
  reason: string | null;
  created_at: string;
}

export interface ScheduledPostItem {
  id: string;
  project_id: string;
  platform: 'youtube' | 'tiktok';
  title: string;
  description: string;
  hashtags: string;
  scheduled_at: string;
  status: 'scheduled' | 'publishing' | 'published' | 'failed';
  published_url: string | null;
  error_message: string | null;
  created_at: string;
}
