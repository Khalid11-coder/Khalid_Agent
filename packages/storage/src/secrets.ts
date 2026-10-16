import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * Turns secrets (API keys) into opaque references stored in the database, and back.
 *
 * Reference formats:
 *   env:NAME      — read from the environment at use time (nothing stored)
 *   enc:v1:…      — AES-256-GCM ciphertext; the key lives in a separate file in the data dir
 *
 * The desktop app will add an OS-keychain codec (Electron safeStorage / DPAPI) behind the same interface.
 */
export interface SecretCodec {
  encode(plain: string): string;
  decode(ref: string): string | null;
}

export const envRef = (name: string): string => `env:${name}`;

export function describeSecretRef(ref: string | null): string {
  if (!ref) return 'none';
  if (ref.startsWith('env:')) return `$${ref.slice(4)}`;
  if (ref.startsWith('enc:')) return 'encrypted';
  return 'unknown';
}

export class LocalSecretCodec implements SecretCodec {
  private cachedKey: Buffer | null = null;

  constructor(private readonly keyFile: string) {}

  encode(plain: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key(), iv);
    const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return ['enc', 'v1', iv.toString('base64'), tag.toString('base64'), data.toString('base64')].join(':');
  }

  decode(ref: string): string | null {
    if (ref.startsWith('env:')) return process.env[ref.slice(4)]?.trim() || null;
    const [scheme, version, iv, tag, data] = ref.split(':');
    if (scheme !== 'enc' || version !== 'v1' || !iv || !tag || data === undefined) {
      throw new Error('Unrecognized secret reference');
    }
    const decipher = createDecipheriv('aes-256-gcm', this.key(), Buffer.from(iv, 'base64'));
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8');
  }

  private key(): Buffer {
    if (this.cachedKey) return this.cachedKey;
    if (!existsSync(this.keyFile)) {
      mkdirSync(dirname(this.keyFile), { recursive: true });
      try {
        writeFileSync(this.keyFile, randomBytes(32).toString('base64'), { flag: 'wx', mode: 0o600 });
      } catch (err) {
        // Another process created it first — fall through and read theirs.
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
    }
    const key = Buffer.from(readFileSync(this.keyFile, 'utf8').trim(), 'base64');
    if (key.length !== 32) throw new Error(`Secret key file is corrupt: ${this.keyFile}`);
    this.cachedKey = key;
    return key;
  }
}
