/**
 * OAuth 2.0 Authorization Server
 * Implements RFC 6749 (Authorization Code flow) + RFC 7636 (PKCE)
 * Required for Claude.ai web connector integration
 */

import { createHash, randomBytes } from 'crypto';

import type { Request, Response, Router } from 'express';
import { Router as createRouter } from 'express';

import type {
  OAuthClient,
  AuthorizationCode,
  AccessToken,
  RefreshToken,
  NodeRedCredentials,
  OAuthAuthorizationServerMetadata,
} from '../types/oauth.js';
import { auditLog, auditOrigin } from '../utils/audit-log.js';

import { nodeRedAuth, type NodeRedLoginFailure } from './nodered-login.js';
import { OAuthStateFile, resolveStoreFile, type StoredCredential } from './oauth-store.js';
import { isSignInAllowed } from './signin-allowlist.js';

const TOKEN_TTL_MS = 60 * 60 * 1000; // 1 hour
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const CODE_TTL_MS = 5 * 60 * 1000; // 5 minutes

// Sign-in: an authorization code is only issued after a live check of the
// person's own login against the configured Node-RED instance. Repeated wrong
// logins from one IP are locked out for a while.
const MAX_FAILED_ATTEMPTS = 5;
const FAILED_ATTEMPT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes

// Exact origins (scheme + host + port) that may receive authorization codes.
// Compared against the parsed origin, never as a string prefix: a prefix check
// would also accept look-alike hosts such as https://claude.ai.attacker.example.
const ALLOWED_REDIRECT_ORIGINS = [
  'https://claude.ai',
  'https://app.claude.ai',
  'https://www.claude.ai',
  'https://claude.com',
  'https://www.claude.com',
];

function isProduction(): boolean {
  return process.env.NODE_ENV === 'production';
}

/** True when `uri` is an https URL whose exact origin is a trusted Claude origin. */
export function isTrustedClaudeUrl(uri: string): boolean {
  try {
    const parsed = new URL(uri);
    return parsed.protocol === 'https:' && ALLOWED_REDIRECT_ORIGINS.includes(parsed.origin);
  } catch {
    return false;
  }
}

/** Localhost URLs are accepted for development and tests only, never in production. */
function isLocalDevUrl(uri: string): boolean {
  if (isProduction()) return false;
  try {
    const parsed = new URL(uri);
    return parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
  } catch {
    return false;
  }
}

function isAllowedRedirectUri(uri: string): boolean {
  return isTrustedClaudeUrl(uri) || isLocalDevUrl(uri);
}

export class OAuthServer {
  private clients = new Map<string, OAuthClient>();
  private codes = new Map<string, AuthorizationCode>();
  private tokens = new Map<string, AccessToken>();
  private refreshTokens = new Map<string, RefreshToken>();
  private credentialStore = new Map<string, StoredCredential>();
  private failedAttempts = new Map<string, { count: number; windowStart: number }>();
  private cleanupInterval: NodeJS.Timeout;
  private stateFile: OAuthStateFile | null;
  private persistTimer: NodeJS.Timeout | null = null;

  /**
   * @param options.storeFile where sign-ins are kept across restarts; null keeps
   *   them in memory only. Defaults to OAUTH_STORE_FILE or ./data/oauth-store.json.
   */
  constructor(options: { storeFile?: string | null } = {}) {
    const file = options.storeFile === undefined ? resolveStoreFile() : options.storeFile;
    this.stateFile = file ? new OAuthStateFile(file) : null;
    this.restoreState();
    this.registerDefaultClients();
    // Purge expired tokens and codes every 10 minutes
    this.cleanupInterval = setInterval(() => this.cleanup(), 10 * 60 * 1000);
    this.cleanupInterval.unref();
  }

  // ── Persistence ──────────────────────────────────────────────────────────

  private restoreState(): void {
    const state = this.stateFile?.load();
    if (!state) return;
    const now = Date.now();
    for (const [k, v] of state.clients) this.clients.set(k, v);
    for (const [k, v] of state.credentials) {
      if (v.expiresAt > now) this.credentialStore.set(k, v);
    }
    for (const [k, v] of state.tokens) {
      if (v.expiresAt > now) this.tokens.set(k, v);
    }
    for (const [k, v] of state.refreshTokens) {
      if (v.expiresAt > now) this.refreshTokens.set(k, v);
    }
  }

  /** Write the sign-in state soon; several changes in a row cause one write. */
  private persist(): void {
    if (!this.stateFile?.enabled || this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.flushState();
    }, 200);
    this.persistTimer.unref();
  }

  private flushState(): void {
    this.stateFile?.save({
      clients: [...this.clients],
      tokens: [...this.tokens],
      refreshTokens: [...this.refreshTokens],
      credentials: [...this.credentialStore],
    });
  }

  private cleanup(): void {
    const now = Date.now();
    for (const [k, v] of this.tokens) {
      if (now > v.expiresAt) this.tokens.delete(k);
    }
    for (const [k, v] of this.refreshTokens) {
      if (now > v.expiresAt) this.refreshTokens.delete(k);
    }
    for (const [k, v] of this.codes) {
      if (now > v.expiresAt) this.codes.delete(k);
    }
    for (const [k, v] of this.credentialStore) {
      if (now > v.expiresAt) this.credentialStore.delete(k);
    }
    for (const [k, v] of this.failedAttempts) {
      if (now - v.windowStart > FAILED_ATTEMPT_WINDOW_MS) this.failedAttempts.delete(k);
    }
    this.persist();
  }

  // ── Sign-in brute-force protection ────────────────────────────────────

  isLockedOut(key: string): boolean {
    const entry = this.failedAttempts.get(key);
    if (!entry) return false;
    if (Date.now() - entry.windowStart > FAILED_ATTEMPT_WINDOW_MS) {
      this.failedAttempts.delete(key);
      return false;
    }
    return entry.count >= MAX_FAILED_ATTEMPTS;
  }

  recordFailedAttempt(key: string): void {
    const now = Date.now();
    const entry = this.failedAttempts.get(key);
    if (!entry || now - entry.windowStart > FAILED_ATTEMPT_WINDOW_MS) {
      this.failedAttempts.set(key, { count: 1, windowStart: now });
    } else {
      entry.count += 1;
    }
  }

  clearFailedAttempts(key: string): void {
    this.failedAttempts.delete(key);
  }

  /**
   * Keep a Node-RED login server-side and return its id. It lasts as long as
   * the refresh token (each refresh extends it), but never past `maxExpiresAt`
   * when Node-RED itself gave the login an end date.
   */
  private storeCredentials(credentials: NodeRedCredentials, maxExpiresAt?: number): string {
    const credentialId = randomBytes(20).toString('hex');
    const expiresAt = Math.min(Date.now() + REFRESH_TOKEN_TTL_MS, maxExpiresAt ?? Infinity);
    this.credentialStore.set(credentialId, {
      credentials,
      expiresAt,
      ...(maxExpiresAt !== undefined && { maxExpiresAt }),
    });
    this.persist();
    return credentialId;
  }

  private extendCredentials(credentialId: string): void {
    const entry = this.credentialStore.get(credentialId);
    if (!entry) return;
    entry.expiresAt = Math.min(Date.now() + REFRESH_TOKEN_TTL_MS, entry.maxExpiresAt ?? Infinity);
  }

  private retrieveCredentials(credentialId: string): NodeRedCredentials | null {
    const entry = this.credentialStore.get(credentialId);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.credentialStore.delete(credentialId);
      this.persist();
      return null;
    }
    return entry.credentials;
  }

  getNodeRedCredentials(credentialId: string): NodeRedCredentials | null {
    return this.retrieveCredentials(credentialId);
  }

  destroy(): void {
    clearInterval(this.cleanupInterval);
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
      this.flushState();
    }
  }

  /**
   * Pre-register Claude.ai as a known client.
   * Claude uses dynamic registration, but having a fallback client avoids
   * requiring it.
   */
  private registerDefaultClients(): void {
    const claudeClientId = process.env.OAUTH_CLAUDE_CLIENT_ID || 'claude-ai-client';

    this.clients.set(claudeClientId, {
      clientId: claudeClientId,
      redirectUris: [
        // Claude.ai actual callback URIs (RFC-compliant paths)
        'https://claude.ai/api/mcp/auth_callback',
        'https://claude.com/api/mcp/auth_callback',
        // Legacy / fallback paths
        'https://claude.ai/oauth/callback',
        'https://app.claude.ai/oauth/callback',
        // Localhost redirects for testing (dropped in production)
        'http://localhost:3000/oauth/callback',
        'http://localhost:8080/oauth/callback',
      ].filter(isAllowedRedirectUri),
      name: 'Claude.ai',
      scopes: ['mcp:read', 'mcp:write', 'mcp:admin'],
    });
  }

  /**
   * Register a new client (Dynamic Client Registration — RFC 7591)
   */
  registerClient(client: Omit<OAuthClient, 'clientId'>): OAuthClient {
    const clientId = randomBytes(16).toString('hex');
    const full: OAuthClient = { ...client, clientId };
    this.clients.set(clientId, full);
    this.persist();
    return full;
  }

  getClient(clientId: string): OAuthClient | undefined {
    return this.clients.get(clientId);
  }

  // ── Authorization Code ────────────────────────────────────────────────────

  createAuthorizationCode(
    params: Omit<AuthorizationCode, 'code' | 'expiresAt' | 'credentialId'> & {
      nodeRedCredentials?: NodeRedCredentials;
      credentialsExpireAt?: number | undefined;
    }
  ): AuthorizationCode {
    const { nodeRedCredentials, credentialsExpireAt, ...rest } = params;
    const credentialId = nodeRedCredentials
      ? this.storeCredentials(nodeRedCredentials, credentialsExpireAt)
      : undefined;
    const code: AuthorizationCode = {
      ...rest,
      ...(credentialId && { credentialId }),
      code: randomBytes(32).toString('hex'),
      expiresAt: Date.now() + CODE_TTL_MS,
    };
    this.codes.set(code.code, code);
    return code;
  }

  consumeAuthorizationCode(code: string): AuthorizationCode | null {
    const entry = this.codes.get(code);
    this.codes.delete(code); // single-use
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) return null;
    return entry;
  }

  // ── Access Token ─────────────────────────────────────────────────────────

  createAccessToken(
    params: Omit<AccessToken, 'token' | 'expiresAt' | 'credentialId'> & {
      nodeRedCredentials?: NodeRedCredentials;
      credentialId?: string;
    }
  ): AccessToken {
    const { nodeRedCredentials, credentialId: incomingCredentialId, ...rest } = params;
    // Prefer an already-stored credentialId; otherwise store fresh credentials if provided
    const credentialId =
      incomingCredentialId ??
      (nodeRedCredentials ? this.storeCredentials(nodeRedCredentials) : undefined);
    const token: AccessToken = {
      ...rest,
      ...(credentialId && { credentialId }),
      token: randomBytes(40).toString('hex'),
      expiresAt: Date.now() + TOKEN_TTL_MS,
    };
    this.tokens.set(token.token, token);
    this.persist();
    return token;
  }

  /**
   * A token is valid only while its Node-RED login is: once the login has
   * expired the token is refused and the client has to sign in again. A token
   * without a Node-RED login is never valid, so tool calls can't fall back to
   * the server's own Node-RED credentials.
   */
  validateToken(token: string): AccessToken | null {
    const entry = this.tokens.get(token);
    if (!entry) return null;
    if (
      Date.now() > entry.expiresAt ||
      !entry.credentialId ||
      !isSignInAllowed(entry.userId) ||
      !this.retrieveCredentials(entry.credentialId)
    ) {
      this.tokens.delete(token);
      this.persist();
      return null;
    }
    return entry;
  }

  revokeToken(token: string): void {
    if (this.tokens.delete(token)) this.persist();
  }

  // ── Refresh Token ─────────────────────────────────────────────────────────

  createRefreshToken(params: Omit<RefreshToken, 'token' | 'expiresAt'>): RefreshToken {
    const refreshToken: RefreshToken = {
      ...params,
      token: randomBytes(40).toString('hex'),
      expiresAt: Date.now() + REFRESH_TOKEN_TTL_MS,
    };
    this.refreshTokens.set(refreshToken.token, refreshToken);
    this.persist();
    return refreshToken;
  }

  consumeRefreshToken(token: string): RefreshToken | null {
    const entry = this.refreshTokens.get(token);
    if (!this.refreshTokens.delete(token)) return null; // single-use — rotate on refresh
    this.persist();
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) return null;
    if (!isSignInAllowed(entry.userId)) return null;
    if (!entry.credentialId || !this.retrieveCredentials(entry.credentialId)) return null;
    this.extendCredentials(entry.credentialId);
    return entry;
  }

  revokeRefreshToken(token: string): void {
    if (this.refreshTokens.delete(token)) this.persist();
  }

  private withCredentialId(id?: string): { credentialId: string } | Record<never, never> {
    return id ? { credentialId: id } : {};
  }

  /** redirect_uri must be registered, or (for URL-based clients) on an exact trusted origin. */
  private isRedirectAllowedForClient(client: OAuthClient, redirectUri: string): boolean {
    if (client.redirectUris.length === 0) return isAllowedRedirectUri(redirectUri);
    return client.redirectUris.includes(redirectUri);
  }

  // ── PKCE ─────────────────────────────────────────────────────────────────

  verifyCodeChallenge(verifier: string, challenge: string, method: 'S256'): boolean {
    // RFC 7636: verifier must be 43-128 chars, unreserved characters only
    if (verifier.length < 43 || verifier.length > 128) return false;
    if (!/^[A-Za-z0-9\-._~]*$/.test(verifier)) return false;
    const computed = createHash('sha256').update(verifier).digest('base64url');
    return computed === challenge;
  }

  // ── Express Router ────────────────────────────────────────────────────────

  createRouter(baseUrl: string): Router {
    const router = createRouter();

    // ── Discovery ────────────────────────────────────────────────────────
    router.get('/.well-known/oauth-authorization-server', (_req: Request, res: Response) => {
      const meta: OAuthAuthorizationServerMetadata = {
        issuer: baseUrl,
        // Advertise root paths — Claude.ai web ignores these and hardcodes /authorize /token /register,
        // but Claude Code and compliant clients will use these correctly.
        authorization_endpoint: `${baseUrl}/authorize`,
        token_endpoint: `${baseUrl}/token`,
        registration_endpoint: `${baseUrl}/register`,
        revocation_endpoint: `${baseUrl}/oauth/revoke`,
        scopes_supported: ['mcp:read', 'mcp:write', 'mcp:admin'],
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        token_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
        code_challenge_methods_supported: ['S256'],
      };
      res.json(meta);
    });

    // ── Dynamic Client Registration (RFC 7591) ────────────────────────────
    // Claude.ai web hardcodes /register at root, so we expose it there.
    // Keep /oauth/register as well for compliant clients that read the metadata.
    const handleRegister = (req: Request, res: Response): void => {
      const { client_name, redirect_uris, scope } = req.body as {
        client_name?: string;
        redirect_uris?: string[];
        scope?: string;
      };

      if (!redirect_uris?.length) {
        auditLog.logRequest(req, 'oauth.client.register', {
          outcome: 'failure',
          reason: 'missing_redirect_uris',
        });
        res
          .status(400)
          .json({ error: 'invalid_client_metadata', error_description: 'redirect_uris required' });
        return;
      }

      // Validate all redirect URIs against allowlist
      const invalidUris = redirect_uris.filter(uri => !isAllowedRedirectUri(uri));
      if (invalidUris.length > 0) {
        auditLog.logRequest(req, 'oauth.client.register', {
          outcome: 'failure',
          reason: 'redirect_uri_not_allowed',
          redirect_origin: auditOrigin(invalidUris[0]),
        });
        res.status(400).json({
          error: 'invalid_client_metadata',
          error_description: 'One or more redirect_uris are not allowed',
        });
        return;
      }

      const client = this.registerClient({
        name: client_name || 'Unknown Client',
        redirectUris: redirect_uris,
        scopes: scope ? scope.split(' ') : ['mcp:read', 'mcp:write'],
      });

      auditLog.logRequest(req, 'oauth.client.register', {
        outcome: 'success',
        client_id: client.clientId,
        redirect_origin: auditOrigin(redirect_uris[0]),
      });
      res.status(201).json({
        client_id: client.clientId,
        client_name: client.name,
        redirect_uris: client.redirectUris,
        grant_types: ['authorization_code'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      });
    };

    router.post('/register', handleRegister);
    router.post('/oauth/register', handleRegister);

    // ── Authorization Endpoint ────────────────────────────────────────────
    const escHtml = (s: string): string =>
      s
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#x27;');

    // GET /authorize — show the Node-RED sign-in form
    const handleAuthorizeGet = (req: Request, res: Response): void => {
      const {
        client_id,
        redirect_uri,
        response_type,
        state,
        scope,
        code_challenge,
        code_challenge_method,
      } = req.query as Record<string, string | undefined>;

      const auditView = (outcome: 'success' | 'failure', reason?: string): void => {
        auditLog.logRequest(req, 'oauth.authorize.view', {
          outcome,
          reason,
          client_id,
          redirect_origin: auditOrigin(redirect_uri),
        });
      };

      if (!client_id || response_type !== 'code' || !code_challenge) {
        auditView('failure', 'invalid_request');
        res.status(400).json({ error: 'invalid_request' });
        return;
      }

      // Resolve client. Only pre-registered/dynamically registered clients and
      // URL-based client IDs (Client ID Metadata Documents) on a trusted Claude
      // origin are accepted. Any other URL client_id is rejected.
      let client = this.clients.get(client_id);
      if (!client) {
        if (isTrustedClaudeUrl(client_id)) {
          // We skip fetching the metadata document itself because it may be behind
          // Cloudflare or other auth (e.g. claude.ai). Instead we trust the origin
          // and validate redirect_uri against ALLOWED_REDIRECT_ORIGINS below.
          const newClient: OAuthClient = {
            clientId: client_id,
            redirectUris: [], // validated via exact origin check below
            name: client_id,
            scopes: ['mcp:read', 'mcp:write', 'mcp:admin'],
          };
          this.clients.set(client_id, newClient);
          this.persist();
          client = newClient;
        } else if (isLocalDevUrl(client_id)) {
          // Development only (never in production). No metadata fetch: the
          // redirect_uri is validated by isAllowedRedirectUri below.
          const newClient: OAuthClient = {
            clientId: client_id,
            redirectUris: [],
            name: client_id,
            scopes: ['mcp:read', 'mcp:write', 'mcp:admin'],
          };
          this.clients.set(client_id, newClient);
          client = newClient;
        } else {
          auditView('failure', 'unknown_client');
          res.status(400).json({ error: 'invalid_client', error_description: 'Unknown client_id' });
          return;
        }
      }

      // Validate redirect_uri against the client's registered URIs
      if (!redirect_uri) {
        auditView('failure', 'missing_redirect_uri');
        res
          .status(400)
          .json({ error: 'invalid_request', error_description: 'redirect_uri required' });
        return;
      }
      if (!this.isRedirectAllowedForClient(client, redirect_uri)) {
        auditView('failure', 'redirect_uri_mismatch');
        res.status(400).json({
          error: 'invalid_request',
          error_description: 'redirect_uri does not match registered URIs',
        });
        return;
      }

      // Only S256 PKCE is supported
      if (code_challenge_method && code_challenge_method !== 'S256') {
        auditView('failure', 'unsupported_pkce_method');
        res.status(400).json({
          error: 'invalid_request',
          error_description: 'Only S256 code_challenge_method is supported',
        });
        return;
      }

      // Show the sign-in form. The person signs in with their own Node-RED
      // login; the Node-RED target itself is fixed in the server configuration.
      const errorMsg = (req.query.error as string) ?? '';
      auditView('success');
      // Allow embedding from claude.ai (removes frame restrictions)
      res.removeHeader('X-Frame-Options');
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.status(200).send(`<!DOCTYPE html>
<html lang="he" dir="rtl">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>חיבור ל-Node-RED</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: system-ui, -apple-system, sans-serif; background: #f0f2f5; display: flex; align-items: center; justify-content: center; min-height: 100vh; padding: 1rem; }
    .card { background: #fff; border-radius: 12px; box-shadow: 0 4px 24px rgba(0,0,0,.1); padding: 2rem; width: 100%; max-width: 440px; }
    h1 { font-size: 1.4rem; font-weight: 700; margin-bottom: .25rem; color: #111; }
    .subtitle { font-size: .85rem; color: #666; margin-bottom: 1.5rem; }
    label { display: block; font-size: .85rem; font-weight: 600; color: #333; margin-bottom: .3rem; }
    input[type=text], input[type=password] { width: 100%; padding: .6rem .75rem; border: 1px solid #ddd; border-radius: 7px; font-size: .9rem; margin-bottom: 1rem; outline: none; transition: border .15s; }
    input:focus { border-color: #7c3aed; box-shadow: 0 0 0 3px rgba(124,58,237,.15); }
    .error { background: #fee2e2; color: #b91c1c; border: 1px solid #fca5a5; border-radius: 7px; padding: .7rem 1rem; font-size: .85rem; margin-bottom: 1rem; }
    .success { background: #d1fae5; color: #065f46; border: 1px solid #6ee7b7; border-radius: 7px; padding: .7rem 1rem; font-size: .85rem; margin-bottom: 1rem; }
    #submit-btn { width: 100%; padding: .75rem; background: #7c3aed; color: #fff; border: none; border-radius: 7px; font-size: 1rem; font-weight: 600; cursor: pointer; transition: background .15s; }
    #submit-btn:hover:not(:disabled) { background: #6d28d9; }
    #submit-btn:disabled { background: #a78bfa; cursor: not-allowed; }
    .token-box { font-size: .85rem; color: #555; margin-bottom: 1rem; }
    .token-box summary { cursor: pointer; margin-bottom: .5rem; }
    .lock { text-align: center; font-size: .75rem; color: #999; margin-top: 1rem; }
  </style>
</head>
<body>
  <div class="card">
    <h1>🔌 חיבור ל-Node-RED</h1>
    <p class="subtitle">התחבר עם פרטי ההתחברות שלך ל-Node-RED</p>
    <div id="msg-box">${errorMsg ? `<div class="error">⚠️ ${escHtml(errorMsg)}</div>` : ''}</div>

    <label for="username">שם משתמש</label>
    <input type="text" id="username" autocomplete="username">

    <label for="password">סיסמה</label>
    <input type="password" id="password" autocomplete="current-password">

    <details class="token-box">
      <summary>או התחבר עם API token</summary>
      <input type="password" id="api_token" autocomplete="off">
    </details>

    <button id="submit-btn" type="button">התחבר</button>
    <p class="lock">🔒 הפרטים נבדקים מול ה-Node-RED שהשרת מוגדר אליו</p>
  </div>
  <script>
    function showMessage(kind, text) {
      var box = document.getElementById('msg-box');
      box.innerHTML = '';
      var div = document.createElement('div');
      div.className = kind;
      div.textContent = text;
      box.appendChild(div);
    }

    document.getElementById('submit-btn').addEventListener('click', function() {
      var btn = this;
      var username = document.getElementById('username').value;
      var password = document.getElementById('password').value;
      var apiToken = document.getElementById('api_token').value;
      if (!apiToken && (!username || !password)) {
        showMessage('error', '⚠️ יש להזין שם משתמש וסיסמה, או API token');
        return;
      }

      btn.disabled = true;
      btn.textContent = '⏳ מתחבר...';
      document.getElementById('msg-box').innerHTML = '';

      var body = new URLSearchParams({
        _json: '1',
        client_id: ${JSON.stringify(client_id).replace(/</g, '\\u003c')},
        redirect_uri: ${JSON.stringify(redirect_uri).replace(/</g, '\\u003c')},
        response_type: 'code',
        state: ${JSON.stringify(state ?? '').replace(/</g, '\\u003c')},
        scope: ${JSON.stringify(scope ?? '').replace(/</g, '\\u003c')},
        code_challenge: ${JSON.stringify(code_challenge).replace(/</g, '\\u003c')},
        code_challenge_method: ${JSON.stringify(code_challenge_method ?? 'S256').replace(/</g, '\\u003c')},
        username: username,
        password: password,
        api_token: apiToken
      });

      fetch('/authorize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString()
      }).then(function(r) { return r.json(); }).then(function(data) {
        if (data.redirect_to) {
          showMessage('success', '✅ מתחבר ל-Claude...');
          // Navigate top window (works in popup, iframe, and direct tab)
          try { window.top.location.href = data.redirect_to; } catch(e) { window.location.href = data.redirect_to; }
        } else {
          showMessage('error', '⚠️ ' + (data.error_description || data.error || 'שגיאה לא ידועה'));
          btn.disabled = false;
          btn.textContent = 'התחבר';
        }
      }).catch(function(e) {
        showMessage('error', '⚠️ שגיאת רשת: ' + e.message);
        btn.disabled = false;
        btn.textContent = 'התחבר';
      });
    });
  </script>
</body>
</html>`);
    };

    // POST /authorize — check the person's Node-RED login and issue an auth code.
    // The login is checked live against the configured Node-RED (NODERED_URL)
    // and kept server-side; every tool call of this sign-in uses exactly it,
    // never the server's own Node-RED credentials.
    const handleAuthorizePost = async (req: Request, res: Response): Promise<void> => {
      // OAuth params may arrive via hidden form fields (body) or query string — check both
      const merged = {
        ...(req.query as Record<string, string>),
        ...(req.body as Record<string, string>),
      };
      const {
        client_id,
        redirect_uri,
        state,
        scope,
        code_challenge,
        code_challenge_method,
        username,
        password,
        api_token,
      } = merged;

      const auditAuthorize = (
        outcome: 'success' | 'failure',
        reason?: string,
        extra: { user_id?: string; auth_method?: string } = {}
      ): void => {
        res.locals.auditLogged = true;
        auditLog.logRequest(req, 'oauth.authorize', {
          outcome,
          reason,
          client_id,
          redirect_origin: auditOrigin(redirect_uri),
          ...extra,
        });
      };

      // Basic param validation
      if (!client_id || !redirect_uri || !code_challenge) {
        auditAuthorize('failure', 'missing_fields');
        res
          .status(400)
          .json({ error: 'invalid_request', error_description: 'Missing required fields' });
        return;
      }

      // Whether the client wants JSON response (JS fetch) or classic 302 redirect
      const wantsJson = merged._json === '1';
      const clientIp = req.ip ?? req.socket?.remoteAddress ?? 'unknown';

      const sendError = (msg: string, status = 400): void => {
        if (wantsJson) {
          res.status(status).json({ error: msg });
        } else {
          const params = new URLSearchParams({
            client_id,
            redirect_uri,
            response_type: 'code',
            state: state ?? '',
            scope: scope ?? '',
            code_challenge,
            code_challenge_method: code_challenge_method ?? 'S256',
            error: msg,
          });
          res.redirect(302, `/authorize?${params.toString()}`);
        }
      };

      // The client must be known (registered or resolved by GET /authorize)
      const client = this.clients.get(client_id);
      if (!client) {
        auditAuthorize('failure', 'unknown_client');
        res.status(400).json({ error: 'invalid_client', error_description: 'Unknown client_id' });
        return;
      }

      // Validate redirect_uri (re-check after POST)
      if (!this.isRedirectAllowedForClient(client, redirect_uri)) {
        auditAuthorize('failure', 'redirect_uri_mismatch');
        res
          .status(400)
          .json({ error: 'invalid_request', error_description: 'redirect_uri mismatch' });
        return;
      }

      // Require S256 explicitly
      if (!code_challenge_method || code_challenge_method !== 'S256') {
        auditAuthorize('failure', 'unsupported_pkce_method');
        sendError('code_challenge_method must be S256');
        return;
      }

      if (this.isLockedOut(clientIp)) {
        auditAuthorize('failure', 'locked_out');
        sendError('יותר מדי ניסיונות שגויים, נסה שוב מאוחר יותר', 429);
        return;
      }

      const login = await nodeRedAuth.login({ username, password, apiToken: api_token });
      if (!login.ok) {
        const messages: Record<NodeRedLoginFailure, [string, number]> = {
          missing_credentials: ['יש להזין שם משתמש וסיסמה, או API token', 400],
          invalid_credentials: ['פרטי ההתחברות ל-Node-RED שגויים', 401],
          nodered_unreachable: ['אין חיבור ל-Node-RED כרגע, נסה שוב מאוחר יותר', 502],
          nodered_login_disabled: [
            'ב-Node-RED הזה אין התחברות מופעלת, ולכן אי אפשר להתחבר אליו מרחוק',
            503,
          ],
        };
        if (login.reason === 'invalid_credentials' || login.reason === 'missing_credentials') {
          this.recordFailedAttempt(clientIp);
        }
        if (login.reason === 'nodered_login_disabled') {
          console.warn(
            '[AUTH POST] refused: the configured Node-RED answers its admin API without a login'
          );
        }
        auditAuthorize('failure', login.reason);
        const [message, status] = messages[login.reason];
        sendError(message, status);
        return;
      }

      if (!isSignInAllowed(login.userId)) {
        this.recordFailedAttempt(clientIp);
        auditAuthorize('failure', 'user_not_allowed', { user_id: login.userId });
        sendError('המשתמש הזה לא מורשה להתחבר לשרת הזה', 403);
        return;
      }

      this.clearFailedAttempts(clientIp);

      // Issue authorization code; the Node-RED login stays server-side
      const authCode = this.createAuthorizationCode({
        clientId: client_id,
        redirectUri: redirect_uri,
        userId: login.userId,
        scopes: scope ? scope.split(' ') : ['mcp:read', 'mcp:write'],
        codeChallenge: code_challenge,
        codeChallengeMethod: 'S256',
        nodeRedCredentials: login.credentials,
        credentialsExpireAt: login.expiresAt,
      });

      const callbackParams = new URLSearchParams({ code: authCode.code });
      if (state) callbackParams.set('state', state);
      const callbackUrl = `${redirect_uri}?${callbackParams.toString()}`;
      auditAuthorize('success', undefined, {
        user_id: login.userId,
        auth_method: login.credentials.authType,
      });

      if (wantsJson) {
        res.json({ redirect_to: callbackUrl });
      } else {
        res.redirect(302, callbackUrl);
      }
    };

    router.get('/authorize', handleAuthorizeGet);
    router.get('/oauth/authorize', handleAuthorizeGet);
    const authorizePost = (req: Request, res: Response): void => {
      handleAuthorizePost(req, res).catch(() => {
        if (!res.headersSent) res.status(500).json({ error: 'server_error' });
      });
    };
    router.post('/authorize', authorizePost);
    router.post('/oauth/authorize', authorizePost);

    // ── Token Endpoint ────────────────────────────────────────────────────
    // Claude.ai web hardcodes /token, compliant clients use path from metadata.
    const handleToken = (req: Request, res: Response): void => {
      const body = req.body as Record<string, string>;
      const { grant_type, client_id } = body;

      const auditToken = (
        event: 'oauth.token.issue' | 'oauth.token.refresh',
        outcome: 'success' | 'failure',
        fields: { reason?: string; client_id?: string; user_id?: string } = {}
      ): void => {
        res.locals.auditLogged = true;
        auditLog.logRequest(req, event, {
          outcome,
          grant_type,
          client_id: fields.client_id ?? client_id,
          user_id: fields.user_id,
          reason: fields.reason,
        });
      };

      // ── Refresh Token grant (RFC 6749 §6) ──────────────────────────────────
      if (grant_type === 'refresh_token') {
        const { refresh_token } = body;
        if (!refresh_token) {
          auditToken('oauth.token.refresh', 'failure', { reason: 'missing_refresh_token' });
          res
            .status(400)
            .json({ error: 'invalid_request', error_description: 'refresh_token required' });
          return;
        }
        const rt = this.consumeRefreshToken(refresh_token);
        if (!rt) {
          auditToken('oauth.token.refresh', 'failure', { reason: 'invalid_refresh_token' });
          res.status(400).json({
            error: 'invalid_grant',
            error_description: 'Refresh token invalid or expired',
          });
          return;
        }
        if (client_id && rt.clientId !== client_id) {
          auditToken('oauth.token.refresh', 'failure', { reason: 'client_id_mismatch' });
          res.status(400).json({ error: 'invalid_grant', error_description: 'client_id mismatch' });
          return;
        }
        const newAccess = this.createAccessToken({
          clientId: rt.clientId,
          userId: rt.userId,
          scopes: rt.scopes,
          ...this.withCredentialId(rt.credentialId),
        });
        const newRefresh = this.createRefreshToken({
          clientId: rt.clientId,
          userId: rt.userId,
          scopes: rt.scopes,
          ...this.withCredentialId(rt.credentialId),
        });
        auditToken('oauth.token.refresh', 'success', {
          client_id: rt.clientId,
          user_id: rt.userId,
        });
        res.json({
          access_token: newAccess.token,
          token_type: 'Bearer',
          expires_in: Math.floor(TOKEN_TTL_MS / 1000),
          refresh_token: newRefresh.token,
          refresh_token_expires_in: Math.floor(REFRESH_TOKEN_TTL_MS / 1000),
          scope: newAccess.scopes.join(' '),
        });
        return;
      }

      // ── Authorization Code grant (RFC 6749 §4.1) ───────────────────────────
      if (grant_type !== 'authorization_code') {
        auditToken('oauth.token.issue', 'failure', { reason: 'unsupported_grant_type' });
        res.status(400).json({ error: 'unsupported_grant_type' });
        return;
      }

      const { code, redirect_uri, code_verifier } = body;

      if (!code) {
        auditToken('oauth.token.issue', 'failure', { reason: 'missing_code' });
        res.status(400).json({ error: 'invalid_request', error_description: 'code required' });
        return;
      }

      const authCode = this.consumeAuthorizationCode(code);
      if (!authCode) {
        auditToken('oauth.token.issue', 'failure', { reason: 'invalid_code' });
        res
          .status(400)
          .json({ error: 'invalid_grant', error_description: 'Code invalid or expired' });
        return;
      }

      // Only check client_id if provided — public clients (auth method: none) may omit it
      if (client_id && authCode.clientId !== client_id) {
        auditToken('oauth.token.issue', 'failure', { reason: 'client_id_mismatch' });
        res.status(400).json({ error: 'invalid_grant', error_description: 'client_id mismatch' });
        return;
      }

      // PKCE verification (required)
      if (!code_verifier) {
        auditToken('oauth.token.issue', 'failure', { reason: 'missing_code_verifier' });
        res
          .status(400)
          .json({ error: 'invalid_grant', error_description: 'code_verifier required' });
        return;
      }

      const valid = this.verifyCodeChallenge(code_verifier, authCode.codeChallenge, 'S256');
      if (!valid) {
        auditToken('oauth.token.issue', 'failure', { reason: 'pkce_failed' });
        res
          .status(400)
          .json({ error: 'invalid_grant', error_description: 'PKCE verification failed' });
        return;
      }

      if (redirect_uri && authCode.redirectUri && authCode.redirectUri !== redirect_uri) {
        auditToken('oauth.token.issue', 'failure', { reason: 'redirect_uri_mismatch' });
        res
          .status(400)
          .json({ error: 'invalid_grant', error_description: 'redirect_uri mismatch' });
        return;
      }

      const accessToken = this.createAccessToken({
        clientId: authCode.clientId,
        userId: authCode.userId,
        scopes: authCode.scopes,
        ...this.withCredentialId(authCode.credentialId),
      });
      const refreshToken = this.createRefreshToken({
        clientId: authCode.clientId,
        userId: authCode.userId,
        scopes: authCode.scopes,
        ...this.withCredentialId(authCode.credentialId),
      });

      auditToken('oauth.token.issue', 'success', {
        client_id: authCode.clientId,
        user_id: authCode.userId,
      });
      res.json({
        access_token: accessToken.token,
        token_type: 'Bearer',
        expires_in: Math.floor(TOKEN_TTL_MS / 1000),
        refresh_token: refreshToken.token,
        refresh_token_expires_in: Math.floor(REFRESH_TOKEN_TTL_MS / 1000),
        scope: accessToken.scopes.join(' '),
      });
    };

    router.post('/token', handleToken);
    router.post('/oauth/token', handleToken);

    // ── Token Revocation (RFC 7009) ───────────────────────────────────────
    router.post('/oauth/revoke', (req: Request, res: Response) => {
      const { token, token_type_hint } = req.body as { token?: string; token_type_hint?: string };
      if (token) {
        if (token_type_hint === 'refresh_token') {
          this.revokeRefreshToken(token);
        } else if (token_type_hint === 'access_token') {
          this.revokeToken(token);
        } else {
          // RFC 7009 §2.1: try both when hint is absent
          this.revokeToken(token);
          this.revokeRefreshToken(token);
        }
      }
      auditLog.logRequest(req, 'oauth.token.revoke', {
        outcome: token ? 'success' : 'failure',
        reason: token ? undefined : 'missing_token',
        token_type_hint,
      });
      // RFC 7009: always respond 200 regardless of whether token existed
      res.status(200).end();
    });

    return router;
  }
}
