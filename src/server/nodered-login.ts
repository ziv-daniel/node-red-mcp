/**
 * Sign-in check for the OAuth authorization page.
 *
 * The person signing in proves they can reach the configured Node-RED instance
 * (NODERED_URL) with their own login. Whatever they enter is checked live
 * against that instance; nothing typed on the page can change the target.
 *
 * Supported logins, tried in this order:
 *  - API token: sent as a Bearer token.
 *  - Username + password: first as HTTP Basic auth (Node-RED behind a reverse
 *    proxy that asks for Basic auth), then through Node-RED's own adminAuth
 *    password grant (POST /auth/token), which yields a Bearer token.
 *
 * A Node-RED instance that answers its admin API without any login cannot be
 * used for remote sign-in: there would be nothing to check, so the request is
 * refused instead of handing out access to anyone.
 */

import https from 'https';

import axios, { type AxiosInstance } from 'axios';

import type { NodeRedCredentials } from '../types/oauth.js';
import { getTlsRejectUnauthorized } from '../utils/auth.js';

export interface NodeRedLoginInput {
  username?: string | undefined;
  password?: string | undefined;
  apiToken?: string | undefined;
}

export type NodeRedLoginFailure =
  'missing_credentials' | 'invalid_credentials' | 'nodered_unreachable' | 'nodered_login_disabled';

export type NodeRedLoginResult =
  | {
      ok: true;
      credentials: NodeRedCredentials;
      userId: string;
      /** Epoch ms when the credentials stop working, when Node-RED says so. */
      expiresAt?: number | undefined;
    }
  | { ok: false; reason: NodeRedLoginFailure };

/** The URL of the Node-RED instance this server is configured for. */
export function configuredNodeRedUrl(): string {
  return (process.env.NODERED_URL || 'http://localhost:1880').replace(/\/+$/, '');
}

function httpClient(): AxiosInstance {
  return axios.create({
    timeout: 8000,
    maxRedirects: 0,
    validateStatus: () => true,
    httpsAgent: new https.Agent({ rejectUnauthorized: getTlsRejectUnauthorized() }),
    headers: { Accept: 'application/json' },
  });
}

function isAuthRejection(status: number): boolean {
  return status === 401 || status === 403;
}

async function checkLogin(
  http: AxiosInstance,
  baseUrl: string,
  authorization: string
): Promise<'ok' | 'rejected' | 'unreachable'> {
  const res = await http.get(`${baseUrl}/settings`, { headers: { Authorization: authorization } });
  if (res.status >= 200 && res.status < 300) return 'ok';
  if (isAuthRejection(res.status)) return 'rejected';
  return 'unreachable';
}

async function loginToNodeRed(input: NodeRedLoginInput): Promise<NodeRedLoginResult> {
  const username = input.username?.trim() ?? '';
  const password = input.password ?? '';
  const apiToken = input.apiToken?.trim() ?? '';

  if (!apiToken && (!username || !password)) {
    return { ok: false, reason: 'missing_credentials' };
  }

  const baseUrl = configuredNodeRedUrl();
  const http = httpClient();

  try {
    // Refuse when the admin API answers without any login.
    const open = await http.get(`${baseUrl}/settings`);
    if (open.status >= 200 && open.status < 300) {
      return { ok: false, reason: 'nodered_login_disabled' };
    }
    if (!isAuthRejection(open.status)) {
      return { ok: false, reason: 'nodered_unreachable' };
    }

    if (apiToken) {
      const result = await checkLogin(http, baseUrl, `Bearer ${apiToken}`);
      if (result === 'ok') {
        return {
          ok: true,
          credentials: { url: baseUrl, authType: 'bearer', token: apiToken },
          userId: 'api-token',
        };
      }
      return {
        ok: false,
        reason: result === 'rejected' ? 'invalid_credentials' : 'nodered_unreachable',
      };
    }

    // Username + password as HTTP Basic auth (reverse proxy in front of Node-RED)
    const basic = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
    const basicResult = await checkLogin(http, baseUrl, basic);
    if (basicResult === 'ok') {
      return {
        ok: true,
        credentials: { url: baseUrl, authType: 'basic', username, password },
        userId: username,
      };
    }
    if (basicResult === 'unreachable') return { ok: false, reason: 'nodered_unreachable' };

    // Username + password through Node-RED's own adminAuth
    const tokenRes = await http.post(
      `${baseUrl}/auth/token`,
      new URLSearchParams({
        client_id: 'node-red-admin',
        grant_type: 'password',
        scope: '*',
        username,
        password,
      }).toString(),
      { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
    );
    const body = tokenRes.data as { access_token?: unknown; expires_in?: unknown } | undefined;
    if (tokenRes.status === 200 && typeof body?.access_token === 'string' && body.access_token) {
      const token = body.access_token;
      if ((await checkLogin(http, baseUrl, `Bearer ${token}`)) !== 'ok') {
        return { ok: false, reason: 'invalid_credentials' };
      }
      const expiresIn = typeof body.expires_in === 'number' ? body.expires_in : undefined;
      return {
        ok: true,
        credentials: { url: baseUrl, authType: 'bearer', token },
        userId: username,
        expiresAt: expiresIn ? Date.now() + expiresIn * 1000 : undefined,
      };
    }
    return { ok: false, reason: 'invalid_credentials' };
  } catch {
    return { ok: false, reason: 'nodered_unreachable' };
  }
}

/**
 * Indirection so tests can replace the live check:
 * `vi.spyOn(nodeRedAuth, 'login')`.
 */
export const nodeRedAuth = {
  login: loginToNodeRed,
};
