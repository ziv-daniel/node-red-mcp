/**
 * OAuth Server Security & Regression Tests
 *
 * Covers:
 * - Full OAuth2 + PKCE authorization code flow (end-to-end)
 * - PKCE code verifier validation (RFC 7636)
 * - SSRF protection on client metadata fetch
 * - CORS origin enforcement
 * - Credential store (credentials NOT in tokens)
 * - code_challenge_method enforcement
 * - Token exchange validation
 * - Error response format (no [object Object])
 * - Session ownership binding
 */

import { createHash, randomBytes } from 'node:crypto';

import request from 'supertest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { auditLog } from '../utils/audit-log.js';

// ── Hoisted mocks (must be defined before any import resolution) ──────────────
const { mockMcpServer, mockNodeRedClient, MockNodeRedEventListener } = vi.hoisted(() => {
  const nodeRedClient = {
    healthCheck: vi.fn(() => Promise.resolve({ healthy: true, details: {} })),
    getFlows: vi.fn(() => Promise.resolve([])),
    getNodeTypes: vi.fn(() => Promise.resolve([])),
    getRuntimeInfo: vi.fn(() => Promise.resolve({ version: '3.1.0' })),
  };

  const sseHandler = {
    connect: vi.fn(() => 'conn-1'),
    disconnect: vi.fn(),
    subscribe: vi.fn(),
    subscribeWithFilter: vi.fn(),
    unsubscribe: vi.fn(),
    getSubscriptions: vi.fn(() => ({ eventTypes: [], filters: {} })),
    getStats: vi.fn(() => ({
      activeConnections: 0,
      totalConnections: 0,
      messagesSent: 0,
      uptime: 0,
      errors: 0,
      connectionsByEventType: {},
    })),
    getClients: vi.fn(() => []),
    forceDisconnect: vi.fn(() => true),
    sendSystemInfo: vi.fn(),
    sendError: vi.fn(),
    destroy: vi.fn(),
  };

  const mcpServer = {
    getSSEHandler: vi.fn(() => sseHandler),
    getNodeRedClient: vi.fn(() => nodeRedClient),
    listTools: vi.fn(() => Promise.resolve({ tools: [] })),
    listResources: vi.fn(() => Promise.resolve({ resources: [] })),
    listPrompts: vi.fn(() => Promise.resolve({ prompts: [] })),
    callToolPublic: vi.fn(() => Promise.resolve({ content: [{ type: 'text', text: '{}' }] })),
    readResource: vi.fn(() => Promise.resolve({ contents: [] })),
    getPromptPublic: vi.fn(() => Promise.resolve({ messages: [] })),
    start: vi.fn(() => Promise.resolve()),
  };

  const MockNodeRedEventListener = vi.fn().mockImplementation(() => ({
    startEventMonitoring: vi.fn(),
    stopEventMonitoring: vi.fn(),
    getStatus: vi.fn(() => ({ isMonitoring: false })),
    onFlowDeploy: vi.fn(),
  }));

  return { mockMcpServer: mcpServer, mockNodeRedClient: nodeRedClient, MockNodeRedEventListener };
});

vi.mock('../services/nodered-event-listener.js', () => ({
  NodeRedEventListener: MockNodeRedEventListener,
}));

vi.mock('../utils/auth.js', () => ({
  authenticate: vi.fn((_req: any, _res: any, next: any) => next()),
  authenticateAPIKey: vi.fn((req: any, _res: any, next: any) => {
    req.auth = { userId: 'test-user', permissions: ['*'], isAuthenticated: true };
    next();
  }),
  verifyToken: vi.fn(() => null),
  getRateLimitKey: vi.fn((req: any) => req.ip ?? '127.0.0.1'),
  generateToken: vi.fn(() => 'mock-jwt-token'),
  hashPassword: vi.fn(() => 'hashed'),
  comparePassword: vi.fn(() => true),
}));

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeCodeVerifier(): string {
  // RFC 7636: 43-128 chars, unreserved characters
  return randomBytes(32).toString('base64url').slice(0, 64);
}

function makeCodeChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

// ── Test setup ────────────────────────────────────────────────────────────────

let app: any;
let oauthServer: any;

const OWNER_SECRET = 'test-owner-secret-0123456789';
const DEFAULT_CLIENT_ID = 'claude-ai-client';

beforeEach(async () => {
  process.env.NODE_ENV = 'test';
  process.env.JWT_SECRET = 'test-secret-key-minimum-32-chars-xxxx';
  process.env.NODERED_SKIP_CREDENTIAL_VALIDATION = 'true';
  process.env.PUBLIC_URL = 'https://mcp-nodered.danielshaprvt.work';
  process.env.CLAUDE_AUTH_REQUIRED = 'true';
  process.env.OAUTH_OWNER_SECRET = OWNER_SECRET;

  const { ExpressApp } = await import('../server/express-app.js');
  const { OAuthServer } = await import('../server/oauth-server.js');

  oauthServer = new OAuthServer();
  const expressApp = new ExpressApp(mockMcpServer as any);
  app = expressApp.getApp();
});

afterEach(() => {
  vi.clearAllMocks();
});

// ─────────────────────────────────────────────────────────────────────────────
// 1. Full OAuth2 + PKCE Flow
// ─────────────────────────────────────────────────────────────────────────────

describe('Full OAuth2 + PKCE Authorization Code Flow', () => {
  const CLIENT_ID = DEFAULT_CLIENT_ID;
  const REDIRECT_URI = 'https://claude.ai/api/mcp/auth_callback';

  it('GET /authorize returns HTML login form', async () => {
    const verifier = makeCodeVerifier();
    const challenge = makeCodeChallenge(verifier);

    // Register a test client first (server assigns its own client_id)
    const regRes = await request(app)
      .post('/register')
      .set('Content-Type', 'application/json')
      .send({
        client_name: 'Test Client',
        redirect_uris: [REDIRECT_URI],
        scope: 'mcp:read mcp:write',
      });

    // Use the server-assigned client_id from registration response
    const registeredClientId = regRes.body?.client_id ?? 'claude-ai-client';

    const res = await request(app).get('/authorize').query({
      client_id: registeredClientId,
      redirect_uri: REDIRECT_URI,
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'test-state',
      scope: 'mcp:read',
    });

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/html/);
    expect(res.text).toContain('התחבר'); // Hebrew "Connect" button
    expect(res.text).toContain('fetch('); // Uses JS fetch, not native form submit
  });

  it('POST /authorize with _json=1 returns JSON redirect_to on success', async () => {
    const verifier = makeCodeVerifier();
    const challenge = makeCodeChallenge(verifier);

    const res = await request(app).post('/authorize').type('form').send({
      _json: '1',
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'test-state',
      scope: 'mcp:read',
      owner_secret: OWNER_SECRET,
    });

    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('redirect_to');
    expect(res.body.redirect_to).toMatch(/^https:\/\/claude\.ai\/api\/mcp\/auth_callback\?code=/);
    expect(res.body.redirect_to).toContain('state=test-state');

    // error field must NOT be an object (regression: [object Object] bug)
    expect(res.body.error).toBeUndefined();
  });

  it('POST /token exchanges code for access token', async () => {
    const verifier = makeCodeVerifier();
    const challenge = makeCodeChallenge(verifier);

    // Step 1: Get auth code
    const authRes = await request(app).post('/authorize').type('form').send({
      _json: '1',
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'state-123',
      owner_secret: OWNER_SECRET,
    });

    expect(authRes.status).toBe(200);
    const code = new URL(authRes.body.redirect_to).searchParams.get('code');
    expect(code).toBeTruthy();

    // Step 2: Exchange code for token
    const tokenRes = await request(app).post('/token').type('form').send({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      redirect_uri: REDIRECT_URI,
      client_id: CLIENT_ID,
    });

    expect(tokenRes.status).toBe(200);
    expect(tokenRes.body).toHaveProperty('access_token');
    expect(tokenRes.body.token_type).toBe('Bearer');
    expect(tokenRes.body.expires_in).toBeGreaterThan(0);
    expect(tokenRes.body.scope).toBeDefined();

    // SECURITY: access_token must NOT contain credentials
    const token = tokenRes.body.access_token;
    expect(token).not.toContain('admin');
    expect(token).not.toContain('secret');
    expect(token).not.toContain('password');
  });

  it('POST /mcp with valid token returns MCP response', async () => {
    const verifier = makeCodeVerifier();
    const challenge = makeCodeChallenge(verifier);

    // Auth + token
    const authRes = await request(app).post('/authorize').type('form').send({
      _json: '1',
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 's',
      owner_secret: OWNER_SECRET,
    });
    const code = new URL(authRes.body.redirect_to).searchParams.get('code')!;

    const tokenRes = await request(app).post('/token').type('form').send({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      redirect_uri: REDIRECT_URI,
      client_id: CLIENT_ID,
    });
    const accessToken = tokenRes.body.access_token;

    // Use token on MCP endpoint
    const mcpRes = await request(app)
      .post('/mcp')
      .set('Authorization', `Bearer ${accessToken}`)
      .set('Content-Type', 'application/json')
      .send({
        jsonrpc: '2.0',
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {} },
        id: 1,
      });

    expect(mcpRes.status).toBe(200);
    expect(mcpRes.body.result).toHaveProperty('protocolVersion');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. PKCE Validation (RFC 7636)
// ─────────────────────────────────────────────────────────────────────────────

describe('PKCE Validation', () => {
  const CLIENT_ID = DEFAULT_CLIENT_ID;
  const REDIRECT_URI = 'https://claude.ai/api/mcp/auth_callback';

  async function getCode(verifier: string): Promise<string | null> {
    const challenge = makeCodeChallenge(verifier);
    const res = await request(app).post('/authorize').type('form').send({
      _json: '1',
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 's',
      owner_secret: OWNER_SECRET,
    });
    if (res.body.redirect_to) {
      return new URL(res.body.redirect_to).searchParams.get('code');
    }
    return null;
  }

  it('rejects code verifier shorter than 43 chars', async () => {
    const shortVerifier = 'a'.repeat(42); // 42 chars, below minimum
    const code = await getCode(shortVerifier);
    expect(code).toBeTruthy();

    const res = await request(app).post('/token').type('form').send({
      grant_type: 'authorization_code',
      code,
      code_verifier: shortVerifier,
      redirect_uri: REDIRECT_URI,
      client_id: CLIENT_ID,
    });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_grant');
  });

  it('rejects code verifier longer than 128 chars', async () => {
    const longVerifier = 'a'.repeat(129);
    const code = await getCode(longVerifier);
    expect(code).toBeTruthy();

    const res = await request(app).post('/token').type('form').send({
      grant_type: 'authorization_code',
      code,
      code_verifier: longVerifier,
      redirect_uri: REDIRECT_URI,
      client_id: CLIENT_ID,
    });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_grant');
  });

  it('rejects code verifier with invalid characters', async () => {
    const invalidVerifier = `${'a'.repeat(43)}!@#$`; // invalid chars
    const code = await getCode(invalidVerifier);
    expect(code).toBeTruthy();

    const res = await request(app).post('/token').type('form').send({
      grant_type: 'authorization_code',
      code,
      code_verifier: invalidVerifier,
      redirect_uri: REDIRECT_URI,
      client_id: CLIENT_ID,
    });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_grant');
  });

  it('accepts valid 64-char verifier with allowed charset', async () => {
    const validVerifier = makeCodeVerifier(); // 64 chars, base64url
    const code = await getCode(validVerifier);
    expect(code).toBeTruthy();

    const res = await request(app).post('/token').type('form').send({
      grant_type: 'authorization_code',
      code,
      code_verifier: validVerifier,
      redirect_uri: REDIRECT_URI,
      client_id: CLIENT_ID,
    });

    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('access_token');
  });

  it('requires code_verifier in token exchange', async () => {
    const verifier = makeCodeVerifier();
    const code = await getCode(verifier);

    const res = await request(app).post('/token').type('form').send({
      grant_type: 'authorization_code',
      code,
      redirect_uri: REDIRECT_URI,
      client_id: CLIENT_ID,
      // code_verifier deliberately omitted
    });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_grant');
  });

  it('rejects wrong code_verifier (PKCE mismatch)', async () => {
    const correctVerifier = makeCodeVerifier();
    const wrongVerifier = makeCodeVerifier(); // different
    const code = await getCode(correctVerifier);

    const res = await request(app).post('/token').type('form').send({
      grant_type: 'authorization_code',
      code,
      code_verifier: wrongVerifier,
      redirect_uri: REDIRECT_URI,
      client_id: CLIENT_ID,
    });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_grant');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. code_challenge_method enforcement
// ─────────────────────────────────────────────────────────────────────────────

describe('code_challenge_method Enforcement', () => {
  const REDIRECT_URI = 'https://claude.ai/api/mcp/auth_callback';

  it('rejects missing code_challenge_method', async () => {
    const verifier = makeCodeVerifier();
    const challenge = makeCodeChallenge(verifier);

    const res = await request(app).post('/authorize').type('form').send({
      _json: '1',
      client_id: DEFAULT_CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      response_type: 'code',
      code_challenge: challenge,
      // code_challenge_method omitted
      state: 's',
      owner_secret: OWNER_SECRET,
    });

    expect(res.status).toBe(400);
    // error must be a STRING (not an object) to prevent [object Object] display
    expect(typeof res.body.error).toBe('string');
  });

  it('rejects plain code_challenge_method', async () => {
    const verifier = makeCodeVerifier();

    const res = await request(app).post('/authorize').type('form').send({
      _json: '1',
      client_id: DEFAULT_CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      response_type: 'code',
      code_challenge: verifier, // plain method uses raw verifier
      code_challenge_method: 'plain',
      state: 's',
      owner_secret: OWNER_SECRET,
    });

    expect(res.status).toBe(400);
    expect(typeof res.body.error).toBe('string');
  });

  it('requires code_challenge to be present', async () => {
    const res = await request(app).post('/authorize').type('form').send({
      _json: '1',
      client_id: DEFAULT_CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      response_type: 'code',
      // code_challenge omitted
      code_challenge_method: 'S256',
      state: 's',
      owner_secret: OWNER_SECRET,
    });

    expect(res.status).toBe(400);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. Error Response Format (regression: [object Object])
// ─────────────────────────────────────────────────────────────────────────────

describe('Error Response Format — no [object Object]', () => {
  it('sendError returns { error: string } not { error: object }', async () => {
    const res = await request(app).post('/authorize').type('form').send({
      _json: '1',
      client_id: DEFAULT_CLIENT_ID,
      redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
      response_type: 'code',
      code_challenge: 'x',
      code_challenge_method: 'plain', // invalid — triggers error
      state: 's',
      owner_secret: OWNER_SECRET,
    });

    expect(res.status).toBe(400);
    // THE FIX: error must be a string so the browser can display it
    expect(typeof res.body.error).toBe('string');
    expect(res.body.error).not.toEqual(expect.objectContaining({ code: expect.anything() }));
  });

  it('404 handler returns structured error object', async () => {
    const res = await request(app)
      .post('/nonexistent-route')
      .set('Content-Type', 'application/json')
      .send({ test: true });

    expect(res.status).toBe(404);
    // 404 returns { error: { code, message } } — that's OK for API consumers
    // but authorize form errors must return { error: string }
    expect(res.body).toHaveProperty('error');
  });

  it('token endpoint returns string error fields', async () => {
    const res = await request(app).post('/token').type('form').send({
      grant_type: 'authorization_code',
      code: 'invalid-code',
      code_verifier: makeCodeVerifier(),
    });

    expect(res.status).toBe(400);
    expect(typeof res.body.error).toBe('string');
    expect(typeof res.body.error_description).toBe('string');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. Credential Store — credentials not embedded in tokens
// ─────────────────────────────────────────────────────────────────────────────

describe('Credential Store Security', () => {
  const CLIENT_ID = DEFAULT_CLIENT_ID;
  const REDIRECT_URI = 'https://claude.ai/api/mcp/auth_callback';

  it('access token does not contain the owner secret', async () => {
    const verifier = makeCodeVerifier();
    const challenge = makeCodeChallenge(verifier);

    const authRes = await request(app).post('/authorize').type('form').send({
      _json: '1',
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 's',
      owner_secret: OWNER_SECRET,
    });

    const code = new URL(authRes.body.redirect_to).searchParams.get('code')!;
    const tokenRes = await request(app).post('/token').type('form').send({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      redirect_uri: REDIRECT_URI,
      client_id: CLIENT_ID,
    });

    const rawToken = tokenRes.body.access_token;
    // Token must not contain the password in any form
    expect(rawToken).not.toContain(OWNER_SECRET);
    // Token should be an opaque hex/base64 string, not JSON
    expect(() => JSON.parse(rawToken)).toThrow();
  });

  it('access token does not contain Node-RED URL', async () => {
    const verifier = makeCodeVerifier();
    const challenge = makeCodeChallenge(verifier);

    const authRes = await request(app).post('/authorize').type('form').send({
      _json: '1',
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 's',
      owner_secret: OWNER_SECRET,
    });

    const code = new URL(authRes.body.redirect_to).searchParams.get('code')!;
    const tokenRes = await request(app).post('/token').type('form').send({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      redirect_uri: REDIRECT_URI,
      client_id: CLIENT_ID,
    });

    expect(tokenRes.body.access_token).not.toContain('nodered');
  });

  it('credentials can be retrieved via credentialId from OAuthServer', async () => {
    const { OAuthServer } = await import('../server/oauth-server.js');
    const srv = new OAuthServer();

    const verifier = makeCodeVerifier();
    const challenge = makeCodeChallenge(verifier);

    const code = srv.createAuthorizationCode({
      clientId: 'c',
      redirectUri: REDIRECT_URI,
      userId: 'u',
      scopes: ['mcp:read'],
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
      nodeRedCredentials: {
        url: 'https://nodered.example.com',
        authType: 'basic',
        username: 'admin',
        password: 'pw',
      } as any,
    });

    const authCode = srv.consumeAuthorizationCode(code.code);
    expect(authCode).not.toBeNull();
    expect(authCode!.credentialId).toBeDefined();

    const creds = srv.getNodeRedCredentials(authCode!.credentialId!);
    expect(creds).not.toBeNull();
    expect((creds as any).password).toBe('pw');
    expect((creds as any).username).toBe('admin');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 6. SSRF Protection
// ─────────────────────────────────────────────────────────────────────────────

describe('SSRF Protection on client_id metadata fetch', () => {
  it('internal IP as client_id does not trigger outbound fetch', async () => {
    const fetchSpy = vi.spyOn(global, 'fetch').mockResolvedValue(new Response('{}'));
    const verifier = makeCodeVerifier();
    const challenge = makeCodeChallenge(verifier);

    // Send internal IP as client_id
    await request(app).get('/authorize').query({
      client_id: 'http://192.168.68.1/evil-metadata',
      redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 's',
    });

    // global fetch must NOT have been called with internal IP
    const internalFetchCalls = fetchSpy.mock.calls.filter(
      ([url]) => typeof url === 'string' && url.includes('192.168.68.1')
    );
    expect(internalFetchCalls.length).toBe(0);
    fetchSpy.mockRestore();
  });

  it('claude.ai client_id is processed normally', async () => {
    const verifier = makeCodeVerifier();
    const challenge = makeCodeChallenge(verifier);

    const res = await request(app).get('/authorize').query({
      client_id: 'https://claude.ai/oauth/client-metadata.json',
      redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 's',
    });

    // Should show form (200) even if metadata fetch fails in test env
    expect([200, 400]).toContain(res.status);
    if (res.status === 200) {
      expect(res.text).toContain('התחבר');
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 7. CORS Enforcement
// ─────────────────────────────────────────────────────────────────────────────

describe('CORS Origin Enforcement', () => {
  it('allows requests from claude.ai', async () => {
    const res = await request(app)
      .post('/mcp')
      .set('Origin', 'https://claude.ai')
      .set('Content-Type', 'application/json')
      .send({ jsonrpc: '2.0', method: 'initialize', id: 1 });

    // Should NOT get CORS error (may get 401 for missing auth, that's fine)
    expect(res.status).not.toBe(0);
    expect(res.headers['access-control-allow-origin']).toBeDefined();
  });

  it('allows requests from our own domain (form fetch)', async () => {
    const verifier = makeCodeVerifier();
    const challenge = makeCodeChallenge(verifier);

    const res = await request(app)
      .post('/authorize')
      .set('Origin', 'https://mcp-nodered.danielshaprvt.work')
      .type('form')
      .send({
        _json: '1',
        client_id: DEFAULT_CLIENT_ID,
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        response_type: 'code',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state: 's',
        owner_secret: OWNER_SECRET,
      });

    // Must NOT be a CORS error — status 200 or 400 are fine, 500 CORS error is not
    expect(res.status).not.toBe(500);
    // Must have CORS header allowing our domain
    const allowOrigin = res.headers['access-control-allow-origin'];
    if (allowOrigin) {
      expect(allowOrigin).toMatch(/mcp-nodered\.danielshaprvt\.work|claude\.ai|\*/);
    }
  });

  it('blocks requests from unknown external origins on MCP endpoint', async () => {
    const res = await request(app)
      .post('/mcp')
      .set('Origin', 'https://evil-attacker.com')
      .set('Content-Type', 'application/json')
      .send({ jsonrpc: '2.0', method: 'initialize', id: 1 });

    // Either CORS blocks with 500 error or origin header is not set for evil.com
    const allowOrigin = res.headers['access-control-allow-origin'];
    if (allowOrigin) {
      expect(allowOrigin).not.toContain('evil-attacker.com');
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 8. Token Exchange Security
// ─────────────────────────────────────────────────────────────────────────────

describe('Token Exchange Security', () => {
  it('rejects invalid authorization code', async () => {
    const res = await request(app).post('/token').type('form').send({
      grant_type: 'authorization_code',
      code: 'completely-invalid-code-that-doesnt-exist',
      code_verifier: makeCodeVerifier(),
      redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
      client_id: DEFAULT_CLIENT_ID,
    });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_grant');
  });

  it('rejects code reuse (replay attack)', async () => {
    const verifier = makeCodeVerifier();
    const challenge = makeCodeChallenge(verifier);

    const authRes = await request(app).post('/authorize').type('form').send({
      _json: '1',
      client_id: DEFAULT_CLIENT_ID,
      redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 's',
      owner_secret: OWNER_SECRET,
    });

    const code = new URL(authRes.body.redirect_to).searchParams.get('code')!;

    // First use — should succeed
    const first = await request(app).post('/token').type('form').send({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
      client_id: DEFAULT_CLIENT_ID,
    });
    expect(first.status).toBe(200);

    // Second use (replay) — must fail
    const second = await request(app).post('/token').type('form').send({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
      client_id: DEFAULT_CLIENT_ID,
    });
    expect(second.status).toBe(400);
    expect(second.body.error).toBe('invalid_grant');
  });

  it('accepts token exchange when client_id is omitted (public client)', async () => {
    const verifier = makeCodeVerifier();
    const challenge = makeCodeChallenge(verifier);

    const authRes = await request(app).post('/authorize').type('form').send({
      _json: '1',
      client_id: DEFAULT_CLIENT_ID,
      redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 's',
      owner_secret: OWNER_SECRET,
    });

    const code = new URL(authRes.body.redirect_to).searchParams.get('code')!;

    // Token exchange WITHOUT client_id (Claude.ai sometimes omits it)
    const tokenRes = await request(app).post('/token').type('form').send({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
      // client_id omitted
    });

    expect(tokenRes.status).toBe(200);
    expect(tokenRes.body).toHaveProperty('access_token');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 9. MCP Endpoint Auth
// ─────────────────────────────────────────────────────────────────────────────

describe('MCP Endpoint Authentication', () => {
  it('returns 401 without token', async () => {
    const res = await request(app)
      .post('/mcp')
      .set('Content-Type', 'application/json')
      .send({ jsonrpc: '2.0', method: 'initialize', id: 1 });

    expect(res.status).toBe(401);
  });

  it('returns 401 with invalid token', async () => {
    const res = await request(app)
      .post('/mcp')
      .set('Authorization', 'Bearer totally-fake-invalid-token')
      .set('Content-Type', 'application/json')
      .send({ jsonrpc: '2.0', method: 'initialize', id: 1 });

    expect(res.status).toBe(401);
  });

  it('POST / with jsonrpc body is routed to MCP handler', async () => {
    const res = await request(app)
      .post('/')
      .set('Content-Type', 'application/json')
      .send({ jsonrpc: '2.0', method: 'initialize', id: 1 });

    // Should get 401 (auth required), NOT 404 (route not found)
    expect(res.status).toBe(401);
    // Must not be a "NOT_FOUND" error
    if (res.body.error) {
      expect(typeof res.body.error === 'string' ? res.body.error : res.body.error?.code).not.toBe(
        'NOT_FOUND'
      );
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 10. OAuth Discovery Endpoints
// ─────────────────────────────────────────────────────────────────────────────

describe('OAuth Discovery Endpoints', () => {
  it('GET /.well-known/oauth-authorization-server returns metadata', async () => {
    const res = await request(app).get('/.well-known/oauth-authorization-server');

    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('authorization_endpoint');
    expect(res.body).toHaveProperty('token_endpoint');
    expect(res.body.code_challenge_methods_supported).toContain('S256');
  });

  it('GET /.well-known/oauth-protected-resource returns resource metadata', async () => {
    const res = await request(app).get('/.well-known/oauth-protected-resource');

    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('resource');
    expect(res.body).toHaveProperty('authorization_servers');
  });

  it('GET /mcp returns server info JSON', async () => {
    const res = await request(app).get('/mcp').set('Accept', 'application/json');

    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('name');
    expect(res.body).toHaveProperty('protocolVersion');
    expect(res.body).toHaveProperty('endpoint');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 12. Owner Gate — only the owner can obtain an authorization code
// ─────────────────────────────────────────────────────────────────────────────

describe('Owner Gate', () => {
  const REDIRECT_URI = 'https://claude.ai/api/mcp/auth_callback';

  function authorizeBody(extra: Record<string, string> = {}): Record<string, string> {
    const verifier = makeCodeVerifier();
    return {
      _json: '1',
      client_id: DEFAULT_CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      response_type: 'code',
      code_challenge: makeCodeChallenge(verifier),
      code_challenge_method: 'S256',
      state: 's',
      ...extra,
    };
  }

  async function getAccessToken(extra: Record<string, string>): Promise<string> {
    const verifier = makeCodeVerifier();
    const authRes = await request(app)
      .post('/authorize')
      .type('form')
      .send({
        ...authorizeBody(extra),
        code_challenge: makeCodeChallenge(verifier),
      });
    expect(authRes.status).toBe(200);
    const code = new URL(authRes.body.redirect_to).searchParams.get('code')!;
    const tokenRes = await request(app).post('/token').type('form').send({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      redirect_uri: REDIRECT_URI,
      client_id: DEFAULT_CLIENT_ID,
    });
    expect(tokenRes.status).toBe(200);
    return tokenRes.body.access_token as string;
  }

  it('refuses to issue a code without the owner secret', async () => {
    const res = await request(app).post('/authorize').type('form').send(authorizeBody());
    expect(res.status).toBe(401);
    expect(res.body.redirect_to).toBeUndefined();
  });

  it('refuses to issue a code with a wrong owner secret', async () => {
    const res = await request(app)
      .post('/authorize')
      .type('form')
      .send(authorizeBody({ owner_secret: 'wrong-secret-0123456789' }));
    expect(res.status).toBe(401);
    expect(res.body.redirect_to).toBeUndefined();
  });

  it('refuses every sign-in when OAUTH_OWNER_SECRET is unset (fail closed)', async () => {
    delete process.env.OAUTH_OWNER_SECRET;
    const res = await request(app)
      .post('/authorize')
      .type('form')
      .send(authorizeBody({ owner_secret: '' }));
    expect(res.status).toBe(503);
    expect(res.body.redirect_to).toBeUndefined();

    const res2 = await request(app)
      .post('/authorize')
      .type('form')
      .send(authorizeBody({ owner_secret: OWNER_SECRET }));
    expect(res2.status).toBe(503);
    expect(res2.body.redirect_to).toBeUndefined();
  });

  it('refuses every sign-in when OAUTH_OWNER_SECRET is too short', async () => {
    process.env.OAUTH_OWNER_SECRET = 'short';
    const res = await request(app)
      .post('/authorize')
      .type('form')
      .send(authorizeBody({ owner_secret: 'short' }));
    expect(res.status).toBe(503);
    expect(res.body.redirect_to).toBeUndefined();
  });

  it('locks out after repeated wrong secrets, even if the right one follows', async () => {
    for (let i = 0; i < 5; i++) {
      const res = await request(app)
        .post('/authorize')
        .type('form')
        .send(authorizeBody({ owner_secret: `wrong-secret-attempt-${i}` }));
      expect(res.status).toBe(401);
    }
    const res = await request(app)
      .post('/authorize')
      .type('form')
      .send(authorizeBody({ owner_secret: OWNER_SECRET }));
    expect(res.status).toBe(429);
    expect(res.body.redirect_to).toBeUndefined();
  });

  it('ignores a submitted Node-RED URL and empty token: tools run on the server config only', async () => {
    const axios = (await import('axios')).default;
    const axiosSpy = vi.spyOn(axios, 'get');
    const fetchSpy = vi.spyOn(global, 'fetch');

    const accessToken = await getAccessToken({
      owner_secret: OWNER_SECRET,
      nr_url: 'https://attacker.example',
      auth_type: 'bearer',
      nr_token: '',
    });

    // No outbound request to the submitted URL
    const calledUrls = [
      ...axiosSpy.mock.calls.map(([url]) => url),
      ...fetchSpy.mock.calls.map(([input]) =>
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      ),
    ];
    const touchedAttacker = calledUrls.some(url => url.includes('attacker.example'));
    expect(touchedAttacker).toBe(false);

    const mcpRes = await request(app)
      .post('/mcp')
      .set('Authorization', `Bearer ${accessToken}`)
      .set('Content-Type', 'application/json')
      .send({
        jsonrpc: '2.0',
        method: 'tools/call',
        params: { name: 'get_flows', arguments: {} },
        id: 2,
      });
    expect(mcpRes.status).toBe(200);
    expect(mockMcpServer.callToolPublic).toHaveBeenCalledWith('get_flows', {}, undefined);

    axiosSpy.mockRestore();
    fetchSpy.mockRestore();
  });

  it('does not pre-fill or ask for the Node-RED URL in the sign-in form', async () => {
    process.env.NODERED_URL = 'https://nodered.private.example';
    const res = await request(app)
      .get('/authorize')
      .query({
        client_id: DEFAULT_CLIENT_ID,
        redirect_uri: REDIRECT_URI,
        response_type: 'code',
        code_challenge: makeCodeChallenge(makeCodeVerifier()),
        code_challenge_method: 'S256',
        state: 's',
      });
    delete process.env.NODERED_URL;

    expect(res.status).toBe(200);
    expect(res.text).not.toContain('nodered.private.example');
    expect(res.text).not.toContain('nr_url');
    expect(res.text).not.toContain('nr_token');
    expect(res.text).toContain('owner_secret');
  });

  it('escapes script-breaking characters in reflected OAuth parameters', async () => {
    const res = await request(app)
      .get('/authorize')
      .query({
        client_id: DEFAULT_CLIENT_ID,
        redirect_uri: REDIRECT_URI,
        response_type: 'code',
        code_challenge: makeCodeChallenge(makeCodeVerifier()),
        code_challenge_method: 'S256',
        state: '</script><script>alert(1)</script>',
      });
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('</script><script>alert(1)');
  });

  /** Capture audit lines written while `fn` runs. */
  async function captureAudit(fn: () => Promise<unknown>): Promise<{
    lines: string[];
    events: Record<string, unknown>[];
  }> {
    const lines: string[] = [];
    auditLog.flush();
    auditLog.setSink(line => lines.push(line));
    try {
      await fn();
    } finally {
      auditLog.setSink(() => undefined);
    }
    return { lines, events: lines.map(l => JSON.parse(l) as Record<string, unknown>) };
  }

  it('audits successful sign-ins with client_id and never the secret or tokens', async () => {
    let accessToken = '';
    const { lines, events } = await captureAudit(async () => {
      accessToken = await getAccessToken({ owner_secret: OWNER_SECRET });
    });
    const success = events.find(e => e.event === 'oauth.authorize' && e.outcome === 'success');
    expect(success).toMatchObject({
      audit: true,
      service: 'node-red-mcp',
      client_id: DEFAULT_CLIENT_ID,
    });
    expect(success?.['@timestamp']).toEqual(expect.any(String));
    expect(events.some(e => e.event === 'oauth.token.issue' && e.outcome === 'success')).toBe(true);
    expect(lines.some(l => l.includes(OWNER_SECRET))).toBe(false);
    expect(lines.some(l => l.includes(accessToken))).toBe(false);
  });

  it('audits failed sign-ins with a reason and without the submitted secret', async () => {
    const { lines, events } = await captureAudit(() =>
      request(app)
        .post('/authorize')
        .type('form')
        .set('CF-Connecting-IP', '203.0.113.7')
        .set('User-Agent', 'audit-test-agent')
        .send(authorizeBody({ owner_secret: 'wrong-secret-not-logged' }))
    );
    const failure = events.find(e => e.event === 'oauth.authorize');
    expect(failure).toMatchObject({
      outcome: 'failure',
      reason: 'wrong_owner_secret',
      client_id: DEFAULT_CLIENT_ID,
      client_ip: '203.0.113.7',
      ip_source: 'cf-connecting-ip',
      user_agent: 'audit-test-agent',
    });
    expect(lines.some(l => l.includes('wrong-secret-not-logged'))).toBe(false);
    // The specific event covers the 401, so no generic duplicate is written
    expect(events.some(e => e.event === 'http.unauthorized')).toBe(false);
  });

  it('audits a missing owner secret and a disabled gate with their reasons', async () => {
    const missing = await captureAudit(() =>
      request(app).post('/authorize').type('form').send(authorizeBody())
    );
    expect(missing.events.find(e => e.event === 'oauth.authorize')?.reason).toBe(
      'missing_owner_secret'
    );

    delete process.env.OAUTH_OWNER_SECRET;
    const disabled = await captureAudit(() =>
      request(app)
        .post('/authorize')
        .type('form')
        .send(authorizeBody({ owner_secret: OWNER_SECRET }))
    );
    expect(disabled.events.find(e => e.event === 'oauth.authorize')?.reason).toBe(
      'owner_secret_not_configured'
    );
  });

  it('audits views of the sign-in page and rejected client_ids', async () => {
    const { events } = await captureAudit(async () => {
      await request(app)
        .get('/authorize')
        .query({
          client_id: DEFAULT_CLIENT_ID,
          redirect_uri: REDIRECT_URI,
          response_type: 'code',
          code_challenge: makeCodeChallenge(makeCodeVerifier()),
          code_challenge_method: 'S256',
        });
      await request(app)
        .get('/authorize')
        .query({
          client_id: 'https://evil.example/client.json',
          redirect_uri: 'https://evil.example/cb',
          response_type: 'code',
          code_challenge: makeCodeChallenge(makeCodeVerifier()),
          code_challenge_method: 'S256',
        });
    });
    const views = events.filter(e => e.event === 'oauth.authorize.view');
    expect(views[0]).toMatchObject({ outcome: 'success', client_id: DEFAULT_CLIENT_ID });
    expect(views[0]?.path).toBeUndefined();
    expect(views[1]).toMatchObject({
      outcome: 'failure',
      reason: 'unknown_client',
      redirect_origin: 'https://evil.example',
    });
  });

  it('audits every MCP tool call with tool, client and outcome but no arguments', async () => {
    const accessToken = await getAccessToken({ owner_secret: OWNER_SECRET });
    const { lines, events } = await captureAudit(() =>
      request(app)
        .post('/mcp')
        .set('Authorization', `Bearer ${accessToken}`)
        .set('Content-Type', 'application/json')
        .send({
          jsonrpc: '2.0',
          method: 'tools/call',
          params: { name: 'get_flows', arguments: { marker: 'argument-not-logged' } },
          id: 3,
        })
    );
    const call = events.find(e => e.event === 'mcp.tool_call');
    expect(call).toMatchObject({
      outcome: 'success',
      tool: 'get_flows',
      client_id: DEFAULT_CLIENT_ID,
      user_id: 'mcp-owner',
      auth_method: 'oauth',
    });
    expect(call?.duration_ms).toEqual(expect.any(Number));
    expect(lines.some(l => l.includes('argument-not-logged'))).toBe(false);
    expect(lines.some(l => l.includes(accessToken))).toBe(false);
  });

  it('audits failed tool calls', async () => {
    const accessToken = await getAccessToken({ owner_secret: OWNER_SECRET });
    mockMcpServer.callToolPublic.mockImplementationOnce(() =>
      Promise.reject(new TypeError('boom with private detail'))
    );
    const { lines, events } = await captureAudit(() =>
      request(app)
        .post('/mcp')
        .set('Authorization', `Bearer ${accessToken}`)
        .set('Content-Type', 'application/json')
        .send({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'get_flows' }, id: 4 })
    );
    expect(events.find(e => e.event === 'mcp.tool_call')).toMatchObject({
      outcome: 'failure',
      reason: 'TypeError',
      tool: 'get_flows',
    });
    expect(lines.some(l => l.includes('private detail'))).toBe(false);
  });

  it('audits 401s on the MCP endpoint without logging the presented token', async () => {
    const { lines, events } = await captureAudit(() =>
      request(app)
        .post('/mcp')
        .set('Authorization', 'Bearer not-a-real-token-value')
        .set('Content-Type', 'application/json')
        .send({ jsonrpc: '2.0', method: 'tools/list', id: 5 })
    );
    expect(events.find(e => e.event === 'http.unauthorized')).toMatchObject({
      outcome: 'failure',
      http_status: 401,
      method: 'POST',
      path: '/mcp',
      auth_method: 'bearer',
    });
    expect(lines.some(l => l.includes('not-a-real-token-value'))).toBe(false);
  });

  it('audits refresh, revoke and client registration', async () => {
    const verifier = makeCodeVerifier();
    const authRes = await request(app)
      .post('/authorize')
      .type('form')
      .send({
        ...authorizeBody({ owner_secret: OWNER_SECRET }),
        code_challenge: makeCodeChallenge(verifier),
      });
    const code = new URL(authRes.body.redirect_to).searchParams.get('code')!;
    const tokenRes = await request(app).post('/token').type('form').send({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      redirect_uri: REDIRECT_URI,
      client_id: DEFAULT_CLIENT_ID,
    });
    const refreshToken = tokenRes.body.refresh_token as string;

    const { lines, events } = await captureAudit(async () => {
      await request(app)
        .post('/token')
        .type('form')
        .send({ grant_type: 'refresh_token', refresh_token: refreshToken });
      await request(app)
        .post('/token')
        .type('form')
        .send({ grant_type: 'refresh_token', refresh_token: refreshToken });
      await request(app)
        .post('/oauth/revoke')
        .type('form')
        .send({ token: refreshToken, token_type_hint: 'refresh_token' });
      await request(app)
        .post('/register')
        .send({ client_name: 'Audit Test', redirect_uris: [REDIRECT_URI] });
      await request(app)
        .post('/register')
        .send({ client_name: 'Evil', redirect_uris: ['https://evil.example/cb'] });
    });

    const refreshes = events.filter(e => e.event === 'oauth.token.refresh');
    expect(refreshes[0]).toMatchObject({ outcome: 'success', client_id: DEFAULT_CLIENT_ID });
    expect(refreshes[1]).toMatchObject({ outcome: 'failure', reason: 'invalid_refresh_token' });
    expect(events.find(e => e.event === 'oauth.token.revoke')).toMatchObject({
      outcome: 'success',
      token_type_hint: 'refresh_token',
    });
    const registrations = events.filter(e => e.event === 'oauth.client.register');
    expect(registrations[0]).toMatchObject({ outcome: 'success' });
    expect(registrations[1]).toMatchObject({
      outcome: 'failure',
      reason: 'redirect_uri_not_allowed',
      redirect_origin: 'https://evil.example',
    });
    expect(lines.some(l => l.includes(refreshToken))).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 13. Client and redirect validation
// ─────────────────────────────────────────────────────────────────────────────

describe('Client and redirect validation', () => {
  it('rejects an unknown non-Claude URL client_id instead of auto-registering it', async () => {
    const res = await request(app)
      .get('/authorize')
      .query({
        client_id: 'https://attacker.example/client.json',
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        response_type: 'code',
        code_challenge: makeCodeChallenge(makeCodeVerifier()),
        code_challenge_method: 'S256',
      });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_client');
  });

  it('rejects POST /authorize for an unregistered client_id', async () => {
    const res = await request(app)
      .post('/authorize')
      .type('form')
      .send({
        _json: '1',
        client_id: 'never-registered',
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        response_type: 'code',
        code_challenge: makeCodeChallenge(makeCodeVerifier()),
        code_challenge_method: 'S256',
        owner_secret: OWNER_SECRET,
      });
    expect(res.status).toBe(400);
    expect(res.body.redirect_to).toBeUndefined();
  });

  it('rejects registration with a look-alike redirect host', async () => {
    const res = await request(app)
      .post('/register')
      .set('Content-Type', 'application/json')
      .send({ client_name: 'x', redirect_uris: ['https://claude.ai.attacker.example/cb'] });
    expect(res.status).toBe(400);
  });

  it('rejects a look-alike redirect host for a URL-based Claude client', async () => {
    const res = await request(app)
      .get('/authorize')
      .query({
        client_id: 'https://claude.ai/oauth/client-metadata.json',
        redirect_uri: 'https://claude.ai.attacker.example/cb',
        response_type: 'code',
        code_challenge: makeCodeChallenge(makeCodeVerifier()),
        code_challenge_method: 'S256',
      });
    expect(res.status).toBe(400);
  });
});
