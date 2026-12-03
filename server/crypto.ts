import crypto from 'node:crypto';
import os from 'node:os';

const ALGORITHM = 'aes-256-gcm';

function getEncryptionKey(): Buffer {
  const rawSecret =
    process.env.ENCRYPTION_KEY?.trim() ||
    process.env.JWT_SECRET?.trim() ||
    `${os.hostname()}:${process.cwd()}:dream-video-ai-vault-2026`;
  return crypto.scryptSync(rawSecret, 'dream-video-ai-salt-v1', 32);
}

const RUNTIME_JWT_FALLBACK = crypto.randomBytes(32).toString('hex');

export function getJwtSecret(): string {
  return process.env.JWT_SECRET?.trim() || RUNTIME_JWT_FALLBACK;
}

export function encryptBuffer(plainBuffer: Buffer): Buffer {
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  const encrypted = Buffer.concat([cipher.update(plainBuffer), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return Buffer.concat([iv, authTag, encrypted]);
}

export function decryptBuffer(encryptedBuffer: Buffer): Buffer {
  const key = getEncryptionKey();
  if (encryptedBuffer.length < 28) {
    throw new Error('Encrypted payload is malformed');
  }
  const iv = encryptedBuffer.subarray(0, 12);
  const authTag = encryptedBuffer.subarray(12, 28);
  const payload = encryptedBuffer.subarray(28);
  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(payload), decipher.final()]);
}

export function encryptText(plainText: string): string {
  const encrypted = encryptBuffer(Buffer.from(plainText, 'utf8'));
  return encrypted.toString('base64');
}

export function decryptText(cipherBase64: string): string {
  const decrypted = decryptBuffer(Buffer.from(cipherBase64, 'base64'));
  return decrypted.toString('utf8');
}

export function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}
