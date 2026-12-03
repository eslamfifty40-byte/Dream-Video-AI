import crypto from 'node:crypto';
import fs from 'node:fs';
import cron from 'node-cron';
import { decryptText, encryptText, getJwtSecret } from './crypto.ts';
import { createNotification, db } from './db.ts';

function getAppBaseUrl(): string {
  return (process.env.APP_URL?.trim() || 'http://localhost:3000').replace(/\/+$/, '');
}

export function getOAuthCallbackUrls() {
  const base = getAppBaseUrl();
  return {
    youtube: `${base}/api/oauth/youtube/callback`,
    tiktok: `${base}/api/oauth/tiktok/callback`,
  };
}

export function getOAuthCapabilities() {
  return {
    youtubeConfigured: Boolean(
      process.env.YOUTUBE_CLIENT_ID?.trim() && process.env.YOUTUBE_CLIENT_SECRET?.trim(),
    ),
    tiktokConfigured: Boolean(
      process.env.TIKTOK_CLIENT_KEY?.trim() && process.env.TIKTOK_CLIENT_SECRET?.trim(),
    ),
    callbacks: getOAuthCallbackUrls(),
  };
}

export function createSignedOAuthState(ownerCodeId: string, platform: 'youtube' | 'tiktok'): string {
  const payload = Buffer.from(
    JSON.stringify({
      ownerCodeId,
      platform,
      nonce: crypto.randomBytes(8).toString('hex'),
      exp: Date.now() + 10 * 60 * 1000,
    }),
  ).toString('base64url');
  const sig = crypto
    .createHmac('sha256', getJwtSecret())
    .update(payload)
    .digest('base64url');
  return `${payload}.${sig}`;
}

export function verifySignedOAuthState(
  state: string,
): { ownerCodeId: string; platform: 'youtube' | 'tiktok' } | null {
  const parts = state.split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  const expectedSig = crypto
    .createHmac('sha256', getJwtSecret())
    .update(payload)
    .digest('base64url');
  if (sig !== expectedSig) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data.ownerCodeId || !data.exp || data.exp < Date.now()) return null;
    return { ownerCodeId: data.ownerCodeId, platform: data.platform };
  } catch {
    return null;
  }
}

export function buildYouTubeAuthUrl(ownerCodeId: string): string {
  const clientId = process.env.YOUTUBE_CLIENT_ID?.trim();
  if (!clientId) {
    throw new Error(
      'مفاتيح YOUTUBE_CLIENT_ID و YOUTUBE_CLIENT_SECRET غير مضافة بعد في ملف .env.',
    );
  }
  const state = createSignedOAuthState(ownerCodeId, 'youtube');
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: getOAuthCallbackUrls().youtube,
    response_type: 'code',
    access_type: 'offline',
    prompt: 'consent',
    scope:
      'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly',
    state,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

export function buildTikTokAuthUrl(ownerCodeId: string): string {
  const clientKey = process.env.TIKTOK_CLIENT_KEY?.trim();
  if (!clientKey) {
    throw new Error(
      'مفاتيح TIKTOK_CLIENT_KEY و TIKTOK_CLIENT_SECRET غير مضافة بعد في ملف .env.',
    );
  }
  const state = createSignedOAuthState(ownerCodeId, 'tiktok');
  const params = new URLSearchParams({
    client_key: clientKey,
    redirect_uri: getOAuthCallbackUrls().tiktok,
    response_type: 'code',
    scope: 'user.info.basic,video.publish,video.upload',
    state,
  });
  return `https://www.tiktok.com/v2/auth/authorize/?${params.toString()}`;
}

export async function exchangeYouTubeCode(code: string, ownerCodeId: string) {
  const clientId = process.env.YOUTUBE_CLIENT_ID?.trim() || '';
  const clientSecret = process.env.YOUTUBE_CLIENT_SECRET?.trim() || '';
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: getOAuthCallbackUrls().youtube,
      grant_type: 'authorization_code',
    }),
  });
  const data = (await res.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    error_description?: string;
  };
  if (!res.ok || !data.access_token) {
    throw new Error(data.error_description || 'فشل ربط حساب يوتيوب.');
  }

  let accountName = 'قناة يوتيوب مربوطة';
  try {
    const chRes = await fetch(
      'https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true',
      { headers: { Authorization: `Bearer ${data.access_token}` } },
    );
    const chJson = (await chRes.json()) as {
      items?: Array<{ snippet?: { title?: string } }>;
    };
    if (chJson.items?.[0]?.snippet?.title) {
      accountName = chJson.items[0].snippet.title;
    }
  } catch {
    // Keep fallback channel label
  }

  const expiresAt = data.expires_in
    ? new Date(Date.now() + data.expires_in * 1000).toISOString()
    : null;

  db.prepare(
    `INSERT INTO oauth_accounts (id, owner_code_id, platform, account_name, encrypted_access_token, encrypted_refresh_token, expires_at, updated_at)
     VALUES (?, ?, 'youtube', ?, ?, ?, ?, ?)
     ON CONFLICT(owner_code_id, platform) DO UPDATE SET
       account_name = excluded.account_name,
       encrypted_access_token = excluded.encrypted_access_token,
       encrypted_refresh_token = COALESCE(excluded.encrypted_refresh_token, oauth_accounts.encrypted_refresh_token),
       expires_at = excluded.expires_at,
       updated_at = excluded.updated_at`,
  ).run(
    crypto.randomUUID(),
    ownerCodeId,
    accountName,
    encryptText(data.access_token),
    data.refresh_token ? encryptText(data.refresh_token) : null,
    expiresAt,
    new Date().toISOString(),
  );
}

export async function exchangeTikTokCode(code: string, ownerCodeId: string) {
  const clientKey = process.env.TIKTOK_CLIENT_KEY?.trim() || '';
  const clientSecret = process.env.TIKTOK_CLIENT_SECRET?.trim() || '';
  const res = await fetch('https://open.tiktokapis.com/v2/oauth/token/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_key: clientKey,
      client_secret: clientSecret,
      redirect_uri: getOAuthCallbackUrls().tiktok,
      grant_type: 'authorization_code',
    }),
  });
  const data = (await res.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    error_description?: string;
  };
  if (!res.ok || !data.access_token) {
    throw new Error(data.error_description || 'فشل ربط حساب تيك توك.');
  }

  let accountName = 'حساب تيك توك مربوط';
  try {
    const userRes = await fetch(
      'https://open.tiktokapis.com/v2/user/info/?fields=display_name',
      { headers: { Authorization: `Bearer ${data.access_token}` } },
    );
    const userJson = (await userRes.json()) as {
      data?: { user?: { display_name?: string } };
    };
    if (userJson.data?.user?.display_name) {
      accountName = userJson.data.user.display_name;
    }
  } catch {
    // Keep fallback name
  }

  const expiresAt = data.expires_in
    ? new Date(Date.now() + data.expires_in * 1000).toISOString()
    : null;

  db.prepare(
    `INSERT INTO oauth_accounts (id, owner_code_id, platform, account_name, encrypted_access_token, encrypted_refresh_token, expires_at, updated_at)
     VALUES (?, ?, 'tiktok', ?, ?, ?, ?, ?)
     ON CONFLICT(owner_code_id, platform) DO UPDATE SET
       account_name = excluded.account_name,
       encrypted_access_token = excluded.encrypted_access_token,
       encrypted_refresh_token = COALESCE(excluded.encrypted_refresh_token, oauth_accounts.encrypted_refresh_token),
       expires_at = excluded.expires_at,
       updated_at = excluded.updated_at`,
  ).run(
    crypto.randomUUID(),
    ownerCodeId,
    accountName,
    encryptText(data.access_token),
    data.refresh_token ? encryptText(data.refresh_token) : null,
    expiresAt,
    new Date().toISOString(),
  );
}

async function getValidAccessToken(
  ownerCodeId: string,
  platform: 'youtube' | 'tiktok',
): Promise<string> {
  const row = db
    .prepare('SELECT * FROM oauth_accounts WHERE owner_code_id = ? AND platform = ?')
    .get(ownerCodeId, platform) as
    | {
        id: string;
        encrypted_access_token: string;
        encrypted_refresh_token: string | null;
        expires_at: string | null;
      }
    | undefined;

  if (!row) {
    throw new Error(
      `حساب ${platform === 'youtube' ? 'يوتيوب' : 'تيك توك'} غير مربوط. قم بربط الحساب أولاً عبر OAuth.`,
    );
  }

  const accessToken = decryptText(row.encrypted_access_token);
  const isExpired =
    row.expires_at && new Date(row.expires_at).getTime() < Date.now() + 60_000;

  if (!isExpired || !row.encrypted_refresh_token) {
    return accessToken;
  }

  const refreshToken = decryptText(row.encrypted_refresh_token);
  if (platform === 'youtube') {
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: process.env.YOUTUBE_CLIENT_ID?.trim() || '',
        client_secret: process.env.YOUTUBE_CLIENT_SECRET?.trim() || '',
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
      }),
    });
    const refreshed = (await res.json()) as { access_token?: string; expires_in?: number };
    if (res.ok && refreshed.access_token) {
      db.prepare(
        'UPDATE oauth_accounts SET encrypted_access_token = ?, expires_at = ?, updated_at = ? WHERE id = ?',
      ).run(
        encryptText(refreshed.access_token),
        refreshed.expires_in
          ? new Date(Date.now() + refreshed.expires_in * 1000).toISOString()
          : null,
        new Date().toISOString(),
        row.id,
      );
      return refreshed.access_token;
    }
  }
  return accessToken;
}

export async function publishVideoToPlatform(params: {
  ownerCodeId: string;
  projectId: string;
  platform: 'youtube' | 'tiktok';
  title: string;
  description: string;
  hashtags: string;
}): Promise<{ publishedUrl: string }> {
  const project = db
    .prepare('SELECT output_video_path, title FROM projects WHERE id = ? AND owner_code_id = ?')
    .get(params.projectId, params.ownerCodeId) as
    | { output_video_path: string | null; title: string }
    | undefined;

  if (!project || !project.output_video_path || !fs.existsSync(project.output_video_path)) {
    throw new Error('ملف الفيديو النهائي غير جاهز بعد للرفع.');
  }

  const accessToken = await getValidAccessToken(params.ownerCodeId, params.platform);
  const videoBuffer = fs.readFileSync(project.output_video_path);
  const tagsList = params.hashtags
    .split(/[\s,،]+/)
    .map((t) => t.replace(/^#/, '').trim())
    .filter(Boolean);

  if (params.platform === 'youtube') {
    // 1. Initiate resumable upload session
    const initRes = await fetch(
      'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json; charset=UTF-8',
          'X-Upload-Content-Length': String(videoBuffer.length),
          'X-Upload-Content-Type': 'video/mp4',
        },
        body: JSON.stringify({
          snippet: {
            title: params.title.slice(0, 100),
            description: `${params.description}\n\n${params.hashtags}`.trim(),
            tags: tagsList,
            defaultLanguage: 'ar',
          },
          status: {
            privacyStatus: 'public',
          },
        }),
      },
    );

    if (!initRes.ok) {
      const errText = await initRes.text();
      throw new Error(`فشل بدء الرفع على يوتيوب: ${errText.slice(0, 140)}`);
    }

    const uploadUrl = initRes.headers.get('location');
    if (!uploadUrl) {
      throw new Error('لم يُرجع يوتيوب رابط الرفع.');
    }

    const putRes = await fetch(uploadUrl, {
      method: 'PUT',
      headers: {
        'Content-Type': 'video/mp4',
        'Content-Length': String(videoBuffer.length),
      },
      body: new Uint8Array(videoBuffer),
    });

    const uploadJson = (await putRes.json()) as { id?: string };
    if (!putRes.ok || !uploadJson.id) {
      throw new Error('فشل رفع ملف الفيديو على يوتيوب.');
    }

    return { publishedUrl: `https://www.youtube.com/watch?v=${uploadJson.id}` };
  }

  // TikTok Content Posting API v2
  const initRes = await fetch(
    'https://open.tiktokapis.com/v2/post/publish/video/init/',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
      },
      body: JSON.stringify({
        post_info: {
          title: `${params.title} ${params.hashtags}`.slice(0, 150),
          privacy_level: 'PUBLIC_TO_EVERYONE',
        },
        source_info: {
          source: 'FILE_UPLOAD',
          video_size: videoBuffer.length,
          chunk_size: videoBuffer.length,
          total_chunk_count: 1,
        },
      }),
    },
  );

  const initJson = (await initRes.json()) as {
    data?: { publish_id?: string; upload_url?: string };
    error?: { message?: string };
  };
  if (!initRes.ok || !initJson.data?.upload_url) {
    throw new Error(initJson.error?.message || 'فشل بدء الرفع على تيك توك.');
  }

  const putRes = await fetch(initJson.data.upload_url, {
    method: 'PUT',
    headers: {
      'Content-Type': 'video/mp4',
      'Content-Range': `bytes 0-${videoBuffer.length - 1}/${videoBuffer.length}`,
      'Content-Length': String(videoBuffer.length),
    },
    body: new Uint8Array(videoBuffer),
  });

  if (!putRes.ok) {
    throw new Error('فشل رفع ملف الفيديو إلى خوادم تيك توك.');
  }

  return {
    publishedUrl: `https://www.tiktok.com/@me/video/${initJson.data.publish_id || 'published'}`,
  };
}

let schedulerStarted = false;

export function startBackgroundPublishScheduler(): void {
  if (schedulerStarted) return;
  schedulerStarted = true;

  cron.schedule('* * * * *', async () => {
    const nowIso = new Date().toISOString();
    const duePosts = db
      .prepare(
        `SELECT * FROM scheduled_posts WHERE status = 'scheduled' AND scheduled_at <= ? ORDER BY scheduled_at ASC LIMIT 5`,
      )
      .all(nowIso) as Array<{
      id: string;
      owner_code_id: string;
      project_id: string;
      platform: 'youtube' | 'tiktok';
      title: string;
      description: string;
      hashtags: string;
    }>;

    for (const post of duePosts) {
      db.prepare(
        `UPDATE scheduled_posts SET status = 'publishing', updated_at = ? WHERE id = ?`,
      ).run(new Date().toISOString(), post.id);

      try {
        const result = await publishVideoToPlatform({
          ownerCodeId: post.owner_code_id,
          projectId: post.project_id,
          platform: post.platform,
          title: post.title,
          description: post.description,
          hashtags: post.hashtags,
        });

        db.prepare(
          `UPDATE scheduled_posts SET status = 'published', published_url = ?, error_message = NULL, updated_at = ? WHERE id = ?`,
        ).run(result.publishedUrl, new Date().toISOString(), post.id);

        createNotification(
          post.owner_code_id,
          'تم النشر المجدول بنجاح!',
          `تم نشر "${post.title}" تلقائياً على ${post.platform === 'youtube' ? 'يوتيوب' : 'تيك توك'}.`,
          'success',
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'فشل النشر المجدول.';
        db.prepare(
          `UPDATE scheduled_posts SET status = 'failed', error_message = ?, updated_at = ? WHERE id = ?`,
        ).run(msg, new Date().toISOString(), post.id);

        createNotification(
          post.owner_code_id,
          'فشل النشر المجدول',
          `تعذر نشر "${post.title}" على ${post.platform === 'youtube' ? 'يوتيوب' : 'تيك توك'}: ${msg}`,
          'error',
        );
      }
    }
  });
}
