/**
 * Keeps OAuth sign-ins across restarts and redeploys.
 *
 * The state (registered clients, access and refresh tokens, and the Node-RED
 * login each sign-in uses) is written to one file, encrypted with AES-256-GCM
 * under a key derived from JWT_SECRET. Without JWT_SECRET nothing is written
 * and sign-ins live in memory only, as before.
 *
 * File location: OAUTH_STORE_FILE, or ./data/oauth-store.json by default.
 * Set OAUTH_STORE_FILE=off to keep sign-ins in memory only.
 */

import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { dirname, resolve } from 'path';

import type { AccessToken, NodeRedCredentials, OAuthClient, RefreshToken } from '../types/oauth.js';

export interface StoredCredential {
  credentials: NodeRedCredentials;
  expiresAt: number;
  /** Hard end date Node-RED gave the login, if any; refreshes never pass it. */
  maxExpiresAt?: number;
}

export interface OAuthState {
  clients: [string, OAuthClient][];
  tokens: [string, AccessToken][];
  refreshTokens: [string, RefreshToken][];
  credentials: [string, StoredCredential][];
}

const FILE_VERSION = 1;

const STORE_WARNINGS = {
  no_key: '[oauth-store] JWT_SECRET is not set; sign-ins are kept in memory only',
  write_failed:
    '[oauth-store] could not write the sign-in store file (check OAUTH_STORE_FILE and its folder permissions); sign-ins are kept in memory only',
} as const;
const KEY_SALT = 'node-red-mcp/oauth-store/v1';

function isTestRun(): boolean {
  return process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST);
}

/** Resolve the store file path, or null when persistence is off. */
export function resolveStoreFile(): string | null {
  const configured = process.env.OAUTH_STORE_FILE?.trim();
  if (configured !== undefined && configured !== '') {
    return ['off', 'none', 'false', 'memory'].includes(configured.toLowerCase())
      ? null
      : resolve(configured);
  }
  if (isTestRun()) return null;
  return resolve(process.cwd(), 'data', 'oauth-store.json');
}

function deriveKey(): Buffer | null {
  const secret = process.env.JWT_SECRET;
  if (!secret || secret.length < 32) return null;
  return scryptSync(secret, KEY_SALT, 32);
}

export class OAuthStateFile {
  private readonly key: Buffer | null;
  private warned = false;

  constructor(private readonly file: string) {
    this.key = deriveKey();
  }

  /** True when the store can write (a file path and an encryption key). */
  get enabled(): boolean {
    return this.key !== null;
  }

  /** Fixed messages only, so nothing from the stored state can reach the log. */
  private warn(kind: 'no_key' | 'write_failed'): void {
    if (this.warned) return;
    this.warned = true;
    console.warn(STORE_WARNINGS[kind]);
  }

  load(): OAuthState | null {
    if (!this.key) {
      this.warn('no_key');
      return null;
    }
    if (!existsSync(this.file)) return null;
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8')) as {
        v?: number;
        iv?: string;
        tag?: string;
        data?: string;
      };
      if (raw.v !== FILE_VERSION || !raw.iv || !raw.tag || !raw.data) return null;
      const decipher = createDecipheriv('aes-256-gcm', this.key, Buffer.from(raw.iv, 'base64'));
      decipher.setAuthTag(Buffer.from(raw.tag, 'base64'));
      const plain = Buffer.concat([
        decipher.update(Buffer.from(raw.data, 'base64')),
        decipher.final(),
      ]).toString('utf8');
      return JSON.parse(plain) as OAuthState;
    } catch {
      // Wrong key (JWT_SECRET changed) or a damaged file: start fresh.
      console.warn('[oauth-store] could not read the saved sign-ins; starting with none');
      return null;
    }
  }

  save(state: OAuthState): void {
    if (!this.key) return;
    try {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', this.key, iv);
      const data = Buffer.concat([cipher.update(JSON.stringify(state), 'utf8'), cipher.final()]);
      const payload = JSON.stringify({
        v: FILE_VERSION,
        iv: iv.toString('base64'),
        tag: cipher.getAuthTag().toString('base64'),
        data: data.toString('base64'),
      });
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
      const tmp = `${this.file}.${process.pid}.tmp`;
      writeFileSync(tmp, payload, { mode: 0o600 });
      renameSync(tmp, this.file);
    } catch {
      // No error details: they could echo part of what was being written.
      this.warn('write_failed');
    }
  }
}
