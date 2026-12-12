/**
 * The sign-in check against the configured Node-RED instance.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const get = vi.fn();
const post = vi.fn();

vi.mock('axios', () => ({
  default: { create: () => ({ get, post }) },
}));

const { nodeRedAuth } = await import('./nodered-login.js');

const BASE = 'https://nodered.test';

function status(code: number, data: unknown = {}) {
  return { status: code, data };
}

describe('Node-RED login check', () => {
  const savedUrl = process.env.NODERED_URL;

  beforeEach(() => {
    process.env.NODERED_URL = `${BASE}/`;
    get.mockReset();
    post.mockReset();
  });

  afterEach(() => {
    if (savedUrl === undefined) delete process.env.NODERED_URL;
    else process.env.NODERED_URL = savedUrl;
  });

  it('asks for a login when nothing was entered', async () => {
    expect(await nodeRedAuth.login({})).toEqual({ ok: false, reason: 'missing_credentials' });
    expect(get).not.toHaveBeenCalled();
  });

  it('refuses sign-in when Node-RED has no login enabled', async () => {
    get.mockResolvedValueOnce(status(200));
    const result = await nodeRedAuth.login({ username: 'a', password: 'b' });
    expect(result).toEqual({ ok: false, reason: 'nodered_login_disabled' });
  });

  it('accepts a username and password that Node-RED takes as Basic auth', async () => {
    get.mockResolvedValueOnce(status(401)).mockResolvedValueOnce(status(200));
    const result = await nodeRedAuth.login({ username: 'admin', password: 'pw' });
    expect(result).toMatchObject({
      ok: true,
      userId: 'admin',
      credentials: { url: BASE, authType: 'basic', username: 'admin', password: 'pw' },
    });
    expect(get.mock.calls[1]![1].headers.Authorization).toBe(
      `Basic ${Buffer.from('admin:pw').toString('base64')}`
    );
  });

  it('falls back to the Node-RED adminAuth password grant', async () => {
    get
      .mockResolvedValueOnce(status(401)) // no login
      .mockResolvedValueOnce(status(401)) // Basic refused
      .mockResolvedValueOnce(status(200)); // issued token works
    post.mockResolvedValueOnce(status(200, { access_token: 'nr-token', expires_in: 3600 }));

    const result = await nodeRedAuth.login({ username: 'admin', password: 'pw' });
    expect(result).toMatchObject({
      ok: true,
      userId: 'admin',
      credentials: { url: BASE, authType: 'bearer', token: 'nr-token' },
    });
    expect(result.ok && result.expiresAt).toBeGreaterThan(Date.now());
    expect(post.mock.calls[0]![0]).toBe(`${BASE}/auth/token`);
  });

  it('rejects a wrong username or password', async () => {
    get.mockResolvedValueOnce(status(401)).mockResolvedValueOnce(status(401));
    post.mockResolvedValueOnce(status(403));
    const result = await nodeRedAuth.login({ username: 'admin', password: 'wrong' });
    expect(result).toEqual({ ok: false, reason: 'invalid_credentials' });
  });

  it('accepts a valid API token and rejects a wrong one', async () => {
    get.mockResolvedValueOnce(status(401)).mockResolvedValueOnce(status(200));
    expect(await nodeRedAuth.login({ apiToken: 'good' })).toMatchObject({
      ok: true,
      credentials: { authType: 'bearer', token: 'good' },
    });

    get.mockResolvedValueOnce(status(401)).mockResolvedValueOnce(status(401));
    expect(await nodeRedAuth.login({ apiToken: 'bad' })).toEqual({
      ok: false,
      reason: 'invalid_credentials',
    });
  });

  it('reports Node-RED as unreachable on network errors and server errors', async () => {
    get.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    expect(await nodeRedAuth.login({ username: 'a', password: 'b' })).toEqual({
      ok: false,
      reason: 'nodered_unreachable',
    });

    get.mockResolvedValueOnce(status(502));
    expect(await nodeRedAuth.login({ username: 'a', password: 'b' })).toEqual({
      ok: false,
      reason: 'nodered_unreachable',
    });
  });

  it('only ever contacts the configured Node-RED URL', async () => {
    get.mockResolvedValue(status(401));
    post.mockResolvedValue(status(401));
    await nodeRedAuth.login({ username: 'a', password: 'b' });
    for (const [url] of [...get.mock.calls, ...post.mock.calls]) {
      expect(String(url).startsWith(`${BASE}/`)).toBe(true);
    }
  });
});
