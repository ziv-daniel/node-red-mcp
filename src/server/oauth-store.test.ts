/**
 * Sign-ins survive a restart through the encrypted store file.
 */

import { mkdtempSync, readFileSync, rmSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { OAuthServer } from './oauth-server.js';
import { OAuthStateFile, resolveStoreFile } from './oauth-store.js';

const LOGIN = {
  url: 'https://nodered.test',
  authType: 'basic' as const,
  username: 'nodered-user',
  password: 'very-secret-nodered-password',
};

describe('OAuth sign-in store', () => {
  let dir: string;
  let file: string;
  const savedSecret = process.env.JWT_SECRET;
  const savedStoreFile = process.env.OAUTH_STORE_FILE;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'oauth-store-'));
    file = join(dir, 'data', 'oauth-store.json');
    process.env.JWT_SECRET = 'store-test-secret-at-least-32-characters';
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    if (savedSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = savedSecret;
    if (savedStoreFile === undefined) delete process.env.OAUTH_STORE_FILE;
    else process.env.OAUTH_STORE_FILE = savedStoreFile;
  });

  it('keeps access tokens, refresh tokens and their Node-RED login across a restart', () => {
    const first = new OAuthServer({ storeFile: file });
    const access = first.createAccessToken({
      clientId: 'c1',
      userId: 'nodered-user',
      scopes: ['mcp:read'],
      nodeRedCredentials: LOGIN,
    });
    const refresh = first.createRefreshToken({
      clientId: 'c1',
      userId: 'nodered-user',
      scopes: ['mcp:read'],
      credentialId: access.credentialId!,
    });
    first.destroy(); // writes the store

    const second = new OAuthServer({ storeFile: file });
    const restored = second.validateToken(access.token);
    expect(restored?.userId).toBe('nodered-user');
    expect(second.getNodeRedCredentials(restored!.credentialId!)).toEqual(LOGIN);
    expect(second.consumeRefreshToken(refresh.token)?.userId).toBe('nodered-user');
    second.destroy();
  });

  it('encrypts the file and keeps it private to the server user', () => {
    const server = new OAuthServer({ storeFile: file });
    server.createAccessToken({
      clientId: 'c1',
      userId: 'nodered-user',
      scopes: [],
      nodeRedCredentials: LOGIN,
    });
    server.destroy();

    const raw = readFileSync(file, 'utf8');
    expect(raw).not.toContain(LOGIN.password);
    expect(raw).not.toContain('nodered-user');
    if (process.platform !== 'win32') {
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
  });

  it('starts with no sign-ins when JWT_SECRET changed', () => {
    const first = new OAuthServer({ storeFile: file });
    const access = first.createAccessToken({
      clientId: 'c1',
      userId: 'u1',
      scopes: [],
      nodeRedCredentials: LOGIN,
    });
    first.destroy();

    process.env.JWT_SECRET = 'a-different-secret-also-32-characters-long';
    const second = new OAuthServer({ storeFile: file });
    expect(second.validateToken(access.token)).toBeNull();
    second.destroy();
  });

  it('writes nothing without JWT_SECRET', () => {
    delete process.env.JWT_SECRET;
    const store = new OAuthStateFile(file);
    expect(store.enabled).toBe(false);
    store.save({ clients: [], tokens: [], refreshTokens: [], credentials: [] });
    expect(() => statSync(file)).toThrow();
  });

  it('OAUTH_STORE_FILE=off keeps sign-ins in memory only', () => {
    process.env.OAUTH_STORE_FILE = 'off';
    expect(resolveStoreFile()).toBeNull();
    process.env.OAUTH_STORE_FILE = file;
    expect(resolveStoreFile()).toBe(file);
  });
});
