/**
 * Express application setup for HTTP transport and SSE endpoints
 */

import { AsyncLocalStorage } from 'node:async_hooks';

import { toNodeHandler, toWebRequest } from '@modelcontextprotocol/node';
import { createMcpHandler, isLegacyRequest } from '@modelcontextprotocol/server';
import cors from 'cors';
import express, { type Request, type Response, type NextFunction } from 'express';
import { rateLimit } from 'express-rate-limit';
import helmet from 'helmet';

import { NodeRedEventListener } from '../services/nodered-event-listener.js';
import type { ApiResponse } from '../types/mcp-extensions.js';
import { auditLog, auditPath } from '../utils/audit-log.js';
import {
  authenticate,
  authenticateAPIKey,
  authenticateBasic,
  verifyToken,
  getRateLimitKey,
} from '../utils/auth.js';
import type { AuthRequest } from '../utils/auth.js';
import {
  errorHandler,
  requestIdMiddleware,
  asyncHandler,
  ValidationError,
} from '../utils/error-handling.js';
import { packageVersion } from '../version.js';

import { McpNodeRedServer } from './mcp-server.js';
import { OAuthServer } from './oauth-server.js';
import { SessionManager } from './session-manager.js';
import { SSEHandler } from './sse-handler.js';

/**
 * Value accepted by Express's `trust proxy` setting.
 */
export type TrustProxySetting = boolean | number | string | string[];

/**
 * Parse the `TRUST_PROXY` environment variable into an Express `trust proxy`
 * value.
 *
 * Left unset, Express does not trust `X-Forwarded-For`, so every request behind
 * a reverse proxy is attributed to the proxy's own address: one shared
 * rate-limit bucket for all clients, and `ERR_ERL_UNEXPECTED_X_FORWARDED_FOR`
 * from express-rate-limit on the first proxied request.
 *
 * Accepted values:
 *   - a number    — hop count, e.g. `1` for a single proxy in front (recommended)
 *   - `false`     — no proxy; use the socket address (the default)
 *   - `true`      — trust every hop. Accepted, but warned about on startup: it
 *                   lets a client spoof its address by sending its own
 *                   `X-Forwarded-For`, and express-rate-limit reports it as
 *                   ERR_ERL_PERMISSIVE_TRUST_PROXY
 *   - anything else — passed through to Express as a trust list, e.g.
 *                   `loopback`, `10.0.0.0/8`, or a comma-separated combination
 */
export function parseTrustProxy(raw: string | undefined): TrustProxySetting {
  const value = raw?.trim();
  if (!value) return false;

  const normalized = value.toLowerCase();
  if (normalized === 'false') return false;
  if (normalized === 'true') {
    console.warn(
      'TRUST_PROXY=true is not recommended: it trusts every hop, so any client can spoof its ' +
        'address — and its rate-limit bucket — by sending its own X-Forwarded-For header. ' +
        'Set the number of proxies in front of this server instead (e.g. TRUST_PROXY=1), ' +
        'or list the trusted addresses (e.g. TRUST_PROXY=loopback,10.0.0.0/8).'
    );
    return true;
  }

  if (/^\d+$/.test(value)) {
    return Number(value);
  }

  const entries = value
    .split(',')
    .map(entry => entry.trim())
    .filter(Boolean);

  return entries.length > 1 ? entries : entries[0]!;
}

/**
 * Single source of truth for `CLAUDE_AUTH_REQUIRED`.
 *
 * This used to be read inline with two different fallbacks (`=== 'true'` in the
 * enforcement path, `!== 'false'` in the discovery/debug reporting paths), so an
 * unset variable made the server report one thing and do another. Auth is
 * required unless the variable is explicitly set to `false`, which matches the
 * unconditional `requireAuth` gate on the MCP/SSE endpoints.
 *
 * Read lazily (not captured at module load) so tests and runtime code that
 * mutate `process.env` still see the current value.
 */
export function isClaudeAuthRequired(): boolean {
  return process.env.CLAUDE_AUTH_REQUIRED?.trim().toLowerCase() !== 'false';
}

export interface ExpressAppConfig {
  port: number;
  host: string;
  cors: {
    origin: string | string[];
    credentials: boolean;
  };
  rateLimit: {
    windowMs: number;
    max: number;
  };
  helmet: boolean;
  /**
   * Express `trust proxy` setting. Defaults to `TRUST_PROXY`, or `false` when
   * that is unset.
   */
  trustProxy: TrustProxySetting;
}

export class ExpressApp {
  private app: express.Application;
  private mcpServer: McpNodeRedServer;
  private sseHandler: SSEHandler;
  private eventListener: NodeRedEventListener;
  private oauthServer: OAuthServer;
  private sessionManager: SessionManager;
  private config: ExpressAppConfig;
  private monitoringInterval: ReturnType<typeof setInterval> | null = null;
  private readonly modernMcpRequest = new AsyncLocalStorage<Request>();
  private readonly modernMcp = toNodeHandler(
    createMcpHandler(() => this.modernMcpServer(), { legacy: 'reject' })
  );

  constructor(mcpServer: McpNodeRedServer, config: Partial<ExpressAppConfig> = {}) {
    this.mcpServer = mcpServer;
    this.sseHandler = mcpServer.getSSEHandler();
    this.eventListener = new NodeRedEventListener(
      this.sseHandler,
      mcpServer.getNodeRedClient(),
      undefined,
      mcpServer.events && ((topic, data) => mcpServer.events?.handle(topic, data))
    );
    this.oauthServer = new OAuthServer();
    this.sessionManager = new SessionManager();

    this.config = {
      port: parseInt(process.env.PORT || '3000'),
      host: process.env.HOST || '0.0.0.0',
      cors: {
        origin: process.env.CORS_ORIGIN?.split(',') || [
          'https://claude.ai',
          'https://www.claude.ai',
        ],
        credentials: process.env.CORS_CREDENTIALS === 'true',
      },
      rateLimit: {
        windowMs: parseInt(process.env.RATE_LIMIT_WINDOW_MS || '900000'), // 15 minutes
        max: parseInt(process.env.RATE_LIMIT_MAX_REQUESTS || '100'),
      },
      helmet: process.env.DISABLE_HELMET !== 'true',
      trustProxy: parseTrustProxy(process.env.TRUST_PROXY),
      ...config,
    };

    this.app = express();
    // Must be set before the rate limiters read req.ip.
    this.app.set('trust proxy', this.config.trustProxy);
    this.setupMiddleware();
    this.setupRoutes();
    this.setupErrorHandling();
  }

  /**
   * Middleware that validates OAuth Bearer tokens (from OAuthServer) or falls
   * back to API key auth. Used on MCP/SSE endpoints.
   */
  private requireAuth = (req: Request, res: Response, next: NextFunction): void => {
    const apiKey = req.headers['x-api-key'] as string;
    if (apiKey) {
      return authenticateAPIKey(req as AuthRequest, res, next);
    }

    const authHeader = req.headers.authorization;
    if (authHeader?.startsWith('Basic ')) {
      return authenticateBasic(req as AuthRequest, res, next);
    }

    if (authHeader?.startsWith('Bearer ')) {
      const token = authHeader.slice(7);

      // Try OAuth opaque token first
      const oauthToken = this.oauthServer.validateToken(token);
      if (oauthToken) {
        (req as AuthRequest).auth = {
          userId: oauthToken.userId,
          permissions: oauthToken.scopes,
          isAuthenticated: true,
        };
        return next();
      }

      // Fall back to JWT
      const payload = verifyToken(token);
      if (payload) {
        (req as AuthRequest).auth = {
          userId: payload.userId,
          permissions: payload.permissions,
          isAuthenticated: true,
          tokenExpiry: new Date(payload.exp! * 1000),
        };
        return next();
      }
    }

    res.status(401).json({ error: 'Authentication required' });
  };

  /** Anonymous requests pass through; a request that sends credentials must be valid. */
  private optionalAuth = (req: Request, res: Response, next: NextFunction): void => {
    if (req.headers.authorization || req.headers['x-api-key']) {
      return this.requireAuth(req, res, next);
    }
    next();
  };

  /**
   * Which auth scheme a request tried, without any of its values.
   */
  private static authMethodOf(req: Request): string {
    if (req.headers['x-api-key']) return 'api_key';
    const auth = req.headers.authorization;
    if (!auth) return 'none';
    if (auth.startsWith('Bearer ')) return 'bearer';
    if (auth.startsWith('Basic ')) return 'basic';
    return 'other';
  }

  /**
   * Who is calling, for the audit log: OAuth client and user, or the user of
   * an API key, Basic or JWT login. Never includes the token itself.
   */
  private auditIdentity(req: Request): {
    client_id?: string;
    user_id?: string;
    auth_method: string;
  } {
    const authMethod = ExpressApp.authMethodOf(req);
    const auth = req.headers.authorization;
    if (auth?.startsWith('Bearer ')) {
      const tokenData = this.oauthServer.validateToken(auth.slice(7));
      if (tokenData) {
        return { client_id: tokenData.clientId, user_id: tokenData.userId, auth_method: 'oauth' };
      }
    }
    const userId = (req as AuthRequest).auth?.userId;
    return { ...(userId ? { user_id: userId } : {}), auth_method: authMethod };
  }

  /**
   * The Node-RED login of the request's OAuth sign-in, or undefined when the
   * request isn't an OAuth sign-in (API key, Basic or JWT callers use the
   * server's configured Node-RED credentials). An OAuth token whose login
   * can't be found is refused rather than falling back.
   */
  private oauthNodeRedCredentials(
    req: Request
  ): Parameters<McpNodeRedServer['callToolPublic']>[2] | undefined {
    const auth = req.headers.authorization;
    if (!auth?.startsWith('Bearer ')) return undefined;
    const tokenData = this.oauthServer.validateToken(auth.slice(7));
    if (!tokenData) return undefined;
    const credentials = tokenData.credentialId
      ? this.oauthServer.getNodeRedCredentials(tokenData.credentialId)
      : null;
    if (!credentials) {
      const error = new Error('This sign-in has no Node-RED login; sign in again');
      error.name = 'MissingNodeRedLogin';
      throw error;
    }
    return credentials;
  }

  /** List resources with the caller's Node-RED login. */
  private async listResourcesFor(req: Request) {
    return this.mcpServer.listResources(this.oauthNodeRedCredentials(req));
  }

  /** Read a resource with the caller's Node-RED login. */
  private async readResourceFor(req: Request, uri: string) {
    return this.mcpServer.readResource(uri, this.oauthNodeRedCredentials(req));
  }

  /**
   * Run an MCP tool and write one audit event with its outcome. Tool
   * arguments and results are never logged.
   */
  private async auditedToolCall(
    req: Request,
    name: string,
    args: Record<string, unknown>,
    nodeRedCredentials?: Parameters<McpNodeRedServer['callToolPublic']>[2]
  ): Promise<unknown> {
    const started = Date.now();
    const identity = this.auditIdentity(req);
    try {
      // A Claude.ai (OAuth) sign-in always runs tools with its own Node-RED
      // login, on every endpoint, never with the server's own credentials.
      const credentials = nodeRedCredentials ?? this.oauthNodeRedCredentials(req);
      const result: unknown = await this.mcpServer.callToolPublic(name, args, credentials);
      const isError =
        typeof result === 'object' &&
        result !== null &&
        (result as { isError?: unknown }).isError === true;
      auditLog.logRequest(req, 'mcp.tool_call', {
        outcome: isError ? 'failure' : 'success',
        reason: isError ? 'tool_error' : undefined,
        tool: name,
        ...identity,
        duration_ms: Date.now() - started,
      });
      return result;
    } catch (error) {
      auditLog.logRequest(req, 'mcp.tool_call', {
        outcome: 'failure',
        reason: error instanceof Error ? error.name : 'error',
        tool: name,
        ...identity,
        duration_ms: Date.now() - started,
      });
      throw error;
    }
  }

  /**
   * Answer a request in protocol 2026-07-28 or later through the MCP SDK.
   * Returns false, leaving the response untouched, for an earlier protocol.
   */
  private async handledAsModernMcp(req: Request, res: Response): Promise<boolean> {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    if (req.body?.jsonrpc !== '2.0') return false;
    if (await isLegacyRequest(await toWebRequest(req, req.body), req.body)) return false;
    await this.modernMcpRequest.run(req, () => this.modernMcp(req, res, req.body));
    return true;
  }

  /** A protocol server for the current request, with its login and audit log. */
  private modernMcpServer() {
    const req = this.modernMcpRequest.getStore();
    if (!req) throw new Error('No request in progress');
    // An OAuth caller has a Node-RED login of their own, which may see less than
    // the server's login that events come from.
    const usesServerLogin = this.auditIdentity(req).auth_method !== 'oauth';
    return this.mcpServer.createServer(
      {
        callTool: (name, args) => this.auditedToolCall(req, name, args),
        listResources: () => this.listResourcesFor(req),
        readResource: uri => this.readResourceFor(req, uri),
      },
      usesServerLogin
    );
  }

  /**
   * Setup Express middleware
   */
  private setupMiddleware(): void {
    // Request ID middleware
    this.app.use(requestIdMiddleware);

    // Audit every 401 that a more specific audit event didn't already cover
    this.app.use((req: Request, res: Response, next: NextFunction) => {
      res.on('finish', () => {
        if (res.statusCode !== 401 || res.locals.auditLogged) return;
        auditLog.logRequest(req, 'http.unauthorized', {
          outcome: 'failure',
          http_status: 401,
          method: req.method,
          path: auditPath(req),
          auth_method: ExpressApp.authMethodOf(req),
        });
      });
      next();
    });

    // Security middleware
    if (this.config.helmet) {
      this.app.use(
        helmet({
          contentSecurityPolicy: {
            directives: {
              defaultSrc: ["'self'"],
              scriptSrc: ["'self'", "'unsafe-inline'"],
              styleSrc: ["'self'", "'unsafe-inline'"],
              imgSrc: ["'self'", 'data:', 'https:'],
              connectSrc: ["'self'"],
            },
          },
          crossOriginOpenerPolicy: false,
        })
      );
    }

    // CORS middleware with Claude compatibility
    this.app.use(
      cors({
        origin: (origin, callback) => {
          const isClaudeMode = process.env.CLAUDE_COMPATIBLE_MODE === 'true';
          const debugConnections = process.env.DEBUG_CLAUDE_CONNECTIONS === 'true';

          if (debugConnections) {
            // CORS origin check completed
          }

          // Allow Claude.ai domains and configured origins
          const configuredOrigins = Array.isArray(this.config.cors.origin)
            ? this.config.cors.origin
            : [this.config.cors.origin];
          const allowedOrigins = [
            'https://claude.ai',
            'https://www.claude.ai',
            'https://app.claude.ai',
            ...configuredOrigins,
          ].filter(Boolean);

          // Also allow the server's own public URL (form is served from our domain)
          const publicUrl = process.env.PUBLIC_URL;
          if (publicUrl) allowedOrigins.push(publicUrl);

          // Allow: no origin (same-origin/server-side), whitelisted origins, wildcard config
          if (!origin || allowedOrigins.some(o => typeof o === 'string' && origin.startsWith(o))) {
            callback(null, true);
          } else if (this.config.cors.origin === '*') {
            callback(null, true);
          } else {
            callback(null, false);
          }
        },
        credentials: this.config.cors.credentials,
        methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
        allowedHeaders: [
          'Content-Type',
          'Authorization',
          'X-API-Key',
          'Cache-Control',
          'X-Requested-With',
          'Accept',
          'Origin',
          'Mcp-Session-Id',
          'Mcp-Protocol-Version',
          'Mcp-Method',
          'Mcp-Name',
        ],
      })
    );

    // Rate limiting — applied broadly
    const limiter = rateLimit({
      windowMs: this.config.rateLimit.windowMs,
      max: this.config.rateLimit.max,
      message: {
        error: 'Too many requests from this IP',
        retryAfter: Math.ceil(this.config.rateLimit.windowMs / 1000),
      },
      keyGenerator: getRateLimitKey,
      standardHeaders: true,
      legacyHeaders: false,
    });
    this.app.use('/api/', limiter);

    // Stricter rate limiting for OAuth and MCP endpoints
    const mcpLimiter = rateLimit({
      windowMs: 60 * 1000, // 1 minute
      max: 60,
      message: { error: 'Too many MCP requests' },
      standardHeaders: true,
      legacyHeaders: false,
    });
    const oauthLimiter = rateLimit({
      windowMs: 15 * 60 * 1000, // 15 minutes
      max: 30,
      message: { error: 'Too many OAuth requests' },
      standardHeaders: true,
      legacyHeaders: false,
    });
    this.app.use('/mcp', mcpLimiter);
    this.app.use('/sse', mcpLimiter);
    this.app.use('/messages', mcpLimiter);
    // oauth-server.ts registers both '/oauth/*' and unprefixed ('/register',
    // '/authorize', '/token') routes for backward compatibility — both must
    // be rate-limited, or the unprefixed variants bypass it entirely.
    this.app.use(['/oauth/', '/register', '/authorize', '/token'], oauthLimiter);

    // Body parsing middleware
    this.app.use(express.json({ limit: '1mb' }));
    this.app.use(express.urlencoded({ extended: true, limit: '1mb' }));

    // Request logging
    this.app.use((req: Request, res: Response, next: NextFunction) => {
      // Request logged silently
      next();
    });
  }

  /**
   * Setup API routes
   */
  private setupRoutes(): void {
    // ── OAuth 2.0 routes (must be before auth middleware) ─────────────────────
    const baseUrl = process.env.PUBLIC_URL || `http://${this.config.host}:${this.config.port}`;
    this.app.use(this.oauthServer.createRouter(baseUrl));

    // ── Root URL rewrite — Claude.ai POSTs to the bare domain the user registered ──
    // Rewrite POST / (with JSON-RPC body) to POST /mcp so the MCP handler picks it up
    this.app.use((req: Request, _res: Response, next: NextFunction) => {
      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
      if (req.path === '/' && req.method === 'POST' && req.body?.jsonrpc) {
        req.url = '/mcp';
      }
      next();
    });

    // ── MCP Streamable HTTP Transport (spec 2025-03-26) ─────────────────────
    // GET /mcp — used by Claude.ai for endpoint discovery / SSE stream
    this.app.get('/mcp', (req: Request, res: Response) => {
      // If client wants SSE, open a stream; otherwise return server info
      if (req.headers.accept?.includes('text/event-stream')) {
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.flushHeaders();
        // Send server info as first event
        const info = {
          name: 'nodered-mcp-server',
          version: packageVersion,
          protocolVersion: '2025-03-26',
        };
        res.write(`data: ${JSON.stringify(info)}\n\n`);
        req.on('close', () => res.end());
      } else {
        const baseUrl = process.env.PUBLIC_URL || `http://${this.config.host}:${this.config.port}`;
        res.json({
          name: 'nodered-mcp-server',
          version: packageVersion,
          protocolVersion: '2025-03-26',
          endpoint: `${baseUrl}/mcp`,
          transport: 'streamable-http',
        });
      }
    });

    // POST /mcp — Single endpoint handles initialize, tools/list, tools/call etc.
    this.app.post(
      '/mcp',
      this.requireAuth,
      asyncHandler(async (req: Request, res: Response) => {
        const sessionId = req.headers['mcp-session-id'] as string | undefined;
        const authReq = req as AuthRequest;

        // Enforce the OAuth token requirement, but only for requests that
        // `requireAuth` let through on a non-Bearer scheme's behalf — API key and
        // Basic clients are already authenticated and must not be rejected here.
        if (isClaudeAuthRequired() && !authReq.auth?.isAuthenticated) {
          const auth = req.headers.authorization;
          if (!auth?.startsWith('Bearer ')) {
            const resourceUrl =
              process.env.PUBLIC_URL || `http://${this.config.host}:${this.config.port}`;
            res.setHeader(
              'WWW-Authenticate',
              `Bearer resource_metadata="${resourceUrl}/.well-known/oauth-protected-resource"`
            );
            return res
              .status(401)
              .json({ error: 'unauthorized', error_description: 'Bearer token required' });
          }
          const token = auth.slice(7);
          const tokenData = this.oauthServer.validateToken(token);
          // A token must carry the Node-RED login it was issued for; without
          // one, tool calls would fall back to the server's own credentials.
          if (!tokenData?.credentialId) {
            const resourceUrl =
              process.env.PUBLIC_URL || `http://${this.config.host}:${this.config.port}`;
            res.setHeader(
              'WWW-Authenticate',
              `Bearer resource_metadata="${resourceUrl}/.well-known/oauth-protected-resource", error="invalid_token"`
            );
            return res
              .status(401)
              .json({ error: 'invalid_token', error_description: 'Token is invalid or expired' });
          }
        }

        if (await this.handledAsModernMcp(req, res)) return;

        // Resolve or create session

        let session = sessionId ? this.sessionManager.get(sessionId) : undefined;
        // Verify session ownership — don't allow one user to hijack another's session
        if (session && authReq.auth?.userId && session.userId !== authReq.auth.userId) {
          session = undefined; // Don't use another user's session
        }
        const isNewSession = !session;
        let nodeRedCredentials = undefined;
        if (!session) {
          // Validate Bearer token if present
          const auth = req.headers.authorization;
          let userId: string | undefined;
          if (auth?.startsWith('Bearer ')) {
            const token = auth.slice(7);
            const tokenData = this.oauthServer.validateToken(token);
            if (tokenData) {
              userId = tokenData.userId;
              nodeRedCredentials = tokenData.credentialId
                ? this.oauthServer.getNodeRedCredentials(tokenData.credentialId)
                : undefined;
            }
          }
          session = this.sessionManager.create(userId);
        } else {
          // Re-extract credentials from token even for existing sessions
          const auth = req.headers.authorization;
          if (auth?.startsWith('Bearer ')) {
            const tokenData = this.oauthServer.validateToken(auth.slice(7));
            if (tokenData) {
              nodeRedCredentials = tokenData.credentialId
                ? this.oauthServer.getNodeRedCredentials(tokenData.credentialId)
                : undefined;
            }
          }
        }

        const { method, params, id, jsonrpc } = req.body as {
          method: string;
          params?: Record<string, unknown>;
          id?: string | number;
          jsonrpc: string;
        };

        if (jsonrpc !== '2.0') {
          return res.status(400).json({
            jsonrpc: '2.0',
            id: id ?? null,
            error: { code: -32600, message: 'Invalid Request — jsonrpc must be 2.0' },
          });
        }

        // Always attach session ID to response
        res.setHeader('Mcp-Session-Id', session.id);
        if (isNewSession) {
          res.setHeader('X-Mcp-Session-Created', 'true');
        }

        let result: unknown;
        try {
          switch (method) {
            case 'initialize':
              this.sessionManager.markInitialized(session.id);
              result = {
                protocolVersion: '2025-03-26',
                capabilities: { tools: {}, resources: {}, prompts: {}, logging: {} },
                serverInfo: { name: 'nodered-mcp-server', version: packageVersion },
              };
              break;

            case 'notifications/initialized':
              // Client acknowledgement — no response body needed
              return res.status(202).end();

            case 'tools/list':
              result = await this.mcpServer.listTools();
              break;

            case 'tools/call':
              if (!params?.name) throw new Error('Tool name required');
              result = await this.auditedToolCall(
                req,
                params.name as string,
                (params.arguments as Record<string, unknown>) || {},
                nodeRedCredentials ?? undefined
              );
              break;

            case 'resources/list':
              result = await this.listResourcesFor(req);
              break;

            case 'resources/read':
              if (!params?.uri) throw new Error('Resource URI required');
              result = await this.readResourceFor(req, params.uri as string);
              break;

            case 'prompts/list':
              result = await this.mcpServer.listPrompts();
              break;

            case 'prompts/get':
              if (!params?.name) throw new Error('Prompt name required');
              result = await this.mcpServer.getPromptPublic(
                params.name as string,
                (params.arguments as Record<string, unknown>) || {}
              );
              break;

            default:
              return res.status(200).json({
                jsonrpc: '2.0',
                id: id ?? null,
                error: { code: -32601, message: `Method not found: ${method}` },
              });
          }
        } catch (err) {
          return res.status(200).json({
            jsonrpc: '2.0',
            id: id ?? null,
            error: {
              code: -32603,
              message: err instanceof Error ? err.message : 'Internal error',
            },
          });
        }

        return res.json({ jsonrpc: '2.0', id: id ?? null, result });
      })
    );

    // DELETE /mcp — session teardown
    this.app.delete('/mcp', (req: Request, res: Response) => {
      const sessionId = req.headers['mcp-session-id'] as string | undefined;
      if (sessionId) this.sessionManager.delete(sessionId);
      res.status(204).end();
    });

    // Health check endpoint (public — minimal info only)
    this.app.get(
      '/health',
      asyncHandler(async (_req: Request, res: Response) => {
        const health = await this.mcpServer.getNodeRedClient().healthCheck();

        res.json({
          status: 'ok',
          nodeRed: health.healthy ? 'connected' : 'unreachable',
          timestamp: new Date().toISOString(),
        });
      })
    );

    // Version/build info endpoint (public — minimal info only).
    // GIT_SHA and BUILD_TIME are injected at Docker build time (see
    // docker/Dockerfile and .github/workflows/ci.yml); they read back as
    // 'unknown' for any build that doesn't set them (e.g. a local `yarn dev`
    // run), which is expected and not an error.
    this.app.get('/version', (_req: Request, res: Response) => {
      res.json({
        version: packageVersion,
        commitSha: process.env.GIT_SHA || 'unknown',
        buildTime: process.env.BUILD_TIME || 'unknown',
      });
    });

    // MCP Server Discovery endpoint (.well-known/mcp.json)
    // As per MCP November 2025 spec for server discovery
    this.app.get('/.well-known/mcp.json', (req: Request, res: Response) => {
      res.json({
        name: 'nodered-mcp-server',
        version: packageVersion,
        description:
          'Model Context Protocol server for Node-RED integration with real-time SSE support',
        protocolVersion: '2025-03-26',
        capabilities: {
          tools: {
            listChanged: false,
          },
          resources: {
            subscribe: false,
            listChanged: false,
          },
          prompts: {
            listChanged: false,
          },
          logging: {},
        },
        endpoints: {
          http: {
            url: `http://${this.config.host}:${this.config.port}`,
            methods: ['POST'],
          },
          sse: {
            url: `http://${this.config.host}:${this.config.port}/sse`,
            methods: ['GET'],
          },
        },
        vendor: {
          author: 'ziv-daniel',
          repository: 'https://github.com/ziv-daniel/node-red-mcp',
          documentation: 'https://github.com/ziv-daniel/node-red-mcp#readme',
        },
        tools: {
          count: 9,
          categories: ['flow-management', 'node-management', 'runtime-monitoring'],
        },
        resources: {
          types: ['flow', 'system'],
        },
        prompts: {
          count: 4,
          categories: ['flow-creation', 'debugging', 'optimization', 'documentation'],
        },
      });
    });

    // OAuth Protected Resource Metadata (RFC 9728)
    // Required by Claude.ai to discover the authorization server
    this.app.get('/.well-known/oauth-protected-resource', (req: Request, res: Response) => {
      const resourceUrl =
        process.env.PUBLIC_URL || `http://${this.config.host}:${this.config.port}`;
      res.json({
        resource: resourceUrl,
        authorization_servers: [resourceUrl],
        scopes_supported: ['mcp:read', 'mcp:write', 'mcp:admin'],
      });
    });

    // Simple ping endpoint for Claude website
    this.app.get('/ping', (req: Request, res: Response) => {
      res.json({
        status: 'ok',
        timestamp: new Date().toISOString(),
        server: 'MCP Node-RED Server',
      });
    });

    // MCP initialization endpoint
    this.app.post(
      '/api/mcp/initialize',
      this.optionalAuth,
      asyncHandler(async (req: Request, res: Response) => {
        const { jsonrpc = '2.0', id = 1 } = req.body;

        try {
          const tools = await this.mcpServer.listTools();
          // Resources come from Node-RED, so only a signed-in caller gets them.
          const resources = (req as AuthRequest).auth?.isAuthenticated
            ? await this.listResourcesFor(req)
            : { resources: [] };
          const prompts = await this.mcpServer.listPrompts();

          const response = {
            jsonrpc,
            id,
            result: {
              protocolVersion: '2025-03-26',
              capabilities: {
                tools: {},
                resources: {},
                prompts: {},
                logging: {},
              },
              serverInfo: {
                name: 'nodered-mcp-server',
                version: packageVersion,
              },
              tools: tools.tools || [],
              resources: resources.resources || [],
              prompts: prompts.prompts || [],
            },
          };

          res.json(response);
        } catch (error) {
          // MCP initialization failed silently
          res.status(500).json({
            jsonrpc,
            id,
            error: {
              code: -32603,
              message: 'Internal error during initialization',
              data: error instanceof Error ? error.message : String(error),
            },
          });
        }
      })
    );

    // API info endpoint
    this.app.get('/api/info', (req: Request, res: Response) => {
      const response: ApiResponse = {
        success: true,
        data: {
          name: 'MCP Node-RED Server',
          version: packageVersion,
          description: 'Model Context Protocol server for Node-RED integration',
          capabilities: {
            tools: true,
            resources: true,
            prompts: true,
            sse: true,
          },
        },
        timestamp: new Date().toISOString(),
      };

      res.json(response);
    });

    // CORS preflight for SSE — handled by the global cors() middleware above

    // Claude website expects /sse endpoint (standard MCP SSE format)
    this.app.get(
      '/sse',
      this.requireAuth,
      asyncHandler(async (req: AuthRequest, res: Response) => {
        try {
          const debugConnections = process.env.DEBUG_CLAUDE_CONNECTIONS === 'true';

          if (debugConnections) {
            console.log('Claude SSE connection established:', {
              userAgent: req.get('User-Agent'),
              origin: req.get('Origin'),
              authenticated: req.auth?.isAuthenticated || false,
              userId: req.auth?.userId,
            });
          }

          // Set proper SSE headers for MCP
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
            'X-MCP-Server': 'nodered-mcp-server',
            'X-MCP-Version': packageVersion,
            'X-MCP-Protocol': '2025-03-26',
          });

          console.log(`MCP SSE client connected (Claude ${req.auth?.userId || 'unknown'})`);

          // Send initial MCP server capabilities immediately
          const serverInfo = {
            jsonrpc: '2.0',
            method: 'server/info',
            params: {
              name: 'nodered-mcp-server',
              version: packageVersion,
              protocolVersion: '2025-03-26',
              capabilities: {
                tools: {},
                resources: {},
                prompts: {},
                logging: {},
              },
            },
          };

          // Send server info as initial SSE event
          res.write(`event: server-info\n`);
          res.write(`data: ${JSON.stringify(serverInfo)}\n\n`);

          // Send available tools list
          try {
            const tools = await this.mcpServer.listTools();
            const toolsEvent = {
              jsonrpc: '2.0',
              method: 'tools/list',
              result: tools,
            };
            res.write(`event: tools-list\n`);
            res.write(`data: ${JSON.stringify(toolsEvent)}\n\n`);
          } catch (error) {
            console.error('Failed to get tools list:', error);
          }

          // Send connection status
          res.write(`event: connection-status\n`);
          res.write(
            `data: {"status": "connected", "timestamp": "${new Date().toISOString()}"}\n\n`
          );

          // Keep connection alive with periodic heartbeat
          const heartbeatInterval = setInterval(() => {
            try {
              res.write(`event: heartbeat\n`);
              res.write(`data: {"timestamp": "${new Date().toISOString()}"}\n\n`);
            } catch (error) {
              clearInterval(heartbeatInterval);
            }
          }, 30000);

          // Handle client disconnect
          req.on('close', () => {
            clearInterval(heartbeatInterval);
            console.log('MCP SSE client disconnected');
          });

          res.on('close', () => {
            clearInterval(heartbeatInterval);
          });

          res.on('error', () => {
            clearInterval(heartbeatInterval);
          });

          // Keep connection open for SSE
          return;
        } catch (error) {
          const debugConnections = process.env.DEBUG_CLAUDE_CONNECTIONS === 'true';

          if (debugConnections) {
            console.error('MCP SSE connection failed:', {
              error: error instanceof Error ? error.message : String(error),
              stack: error instanceof Error ? error.stack : undefined,
              userAgent: req.get('User-Agent'),
              origin: req.get('Origin'),
            });
          } else {
            console.error('MCP SSE connection failed:', error);
          }

          if (!res.headersSent) {
            res.status(500).json({
              error: 'Failed to establish MCP SSE connection',
              details: debugConnections
                ? error instanceof Error
                  ? error.message
                  : String(error)
                : undefined,
              hint: 'Enable DEBUG_CLAUDE_CONNECTIONS=true for more details',
            });
          }
        }
      })
    );

    // MCP JSON-RPC endpoint for Claude website (standard MCP format)
    this.app.post(
      '/messages',
      this.requireAuth,
      asyncHandler(async (req: Request, res: Response) => {
        try {
          const { method, params, id, jsonrpc } = req.body;

          // Validate JSON-RPC 2.0 format
          if (jsonrpc !== '2.0') {
            return res.status(400).json({
              jsonrpc: '2.0',
              id,
              error: {
                code: -32600,
                message: 'Invalid Request - jsonrpc must be 2.0',
              },
            });
          }

          let result;
          switch (method) {
            case 'initialize':
              result = {
                protocolVersion: '2025-03-26',
                capabilities: {
                  tools: {},
                  resources: {},
                  prompts: {},
                  logging: {},
                },
                serverInfo: {
                  name: 'nodered-mcp-server',
                  version: packageVersion,
                },
              };
              break;

            case 'tools/list':
              result = await this.mcpServer.listTools();
              break;

            case 'tools/call':
              if (!params?.name) {
                throw new Error('Tool name is required');
              }
              result = await this.auditedToolCall(req, params.name, params.arguments || {});
              break;

            case 'resources/list':
              result = await this.listResourcesFor(req);
              break;

            case 'resources/read':
              if (!params?.uri) {
                throw new Error('Resource URI is required');
              }
              result = await this.readResourceFor(req, params.uri);
              break;

            case 'prompts/list':
              result = await this.mcpServer.listPrompts();
              break;

            case 'prompts/get':
              if (!params?.name) {
                throw new Error('Prompt name is required');
              }
              result = await this.mcpServer.getPromptPublic(params.name, params.arguments || {});
              break;

            default:
              throw new Error(`Unknown method: ${method}`);
          }

          const response = {
            jsonrpc: '2.0',
            id,
            result,
          };

          return res.json(response);
        } catch (error) {
          const errorResponse = {
            jsonrpc: '2.0',
            id: req.body?.id || null,
            error: {
              code: -32603,
              message: error instanceof Error ? error.message : 'Internal error',
            },
          };
          console.error('MCP JSON-RPC error:', errorResponse);
          return res.status(500).json(errorResponse);
        }
      })
    );

    // MCP JSON-RPC endpoint for tool calls (POST requests) - legacy endpoint
    this.app.post(
      '/api/events',
      this.requireAuth,
      asyncHandler(async (req: Request, res: Response) => {
        try {
          const { method, params, id, jsonrpc } = req.body;

          // Validate JSON-RPC 2.0 format
          if (jsonrpc !== '2.0') {
            return res.status(400).json({
              jsonrpc: '2.0',
              id,
              error: {
                code: -32600,
                message: 'Invalid Request - jsonrpc must be 2.0',
              },
            });
          }

          let result;
          switch (method) {
            case 'initialize':
              result = {
                protocolVersion: '2025-03-26',
                capabilities: {
                  tools: {},
                  resources: {},
                  prompts: {},
                  logging: {},
                },
                serverInfo: {
                  name: 'nodered-mcp-server',
                  version: packageVersion,
                },
              };
              break;

            case 'tools/list':
              result = await this.mcpServer.listTools();
              break;

            case 'tools/call':
              if (!params?.name) {
                throw new Error('Tool name is required');
              }
              result = await this.auditedToolCall(req, params.name, params.arguments || {});
              break;

            case 'resources/list':
              result = await this.listResourcesFor(req);
              break;

            case 'resources/read':
              if (!params?.uri) {
                throw new Error('Resource URI is required');
              }
              result = await this.readResourceFor(req, params.uri);
              break;

            case 'prompts/list':
              result = await this.mcpServer.listPrompts();
              break;

            case 'prompts/get':
              if (!params?.name) {
                throw new Error('Prompt name is required');
              }
              result = await this.mcpServer.getPromptPublic(params.name, params.arguments || {});
              break;

            default:
              throw new Error(`Unknown method: ${method}`);
          }

          const response = {
            jsonrpc: '2.0',
            id,
            result,
          };

          return res.json(response);
        } catch (error) {
          const errorResponse = {
            jsonrpc: '2.0',
            id: req.body?.id || null,
            error: {
              code: -32603,
              message: error instanceof Error ? error.message : 'Internal error',
            },
          };
          return res.status(500).json(errorResponse);
        }
      })
    );

    // Authenticated SSE connection endpoint (for secure access)
    this.app.get(
      '/api/events/secure',
      authenticate,
      asyncHandler(async (req: AuthRequest, res: Response) => {
        try {
          const connectionId = this.sseHandler.connect(req, res);

          // Subscribe to default events
          const defaultSubscriptions = ['heartbeat', 'system-info', 'connection-status'];
          this.sseHandler.subscribe(connectionId, defaultSubscriptions);

          console.log(`SSE client connected: ${connectionId} (authenticated)`);

          // Keep connection open for SSE
          return;
        } catch (error) {
          console.error('SSE connection failed:', error);
          if (!res.headersSent) {
            res.status(500).json({ error: 'Failed to establish SSE connection' });
          }
        }
      })
    );

    // SSE subscription management
    this.app.post(
      '/api/events/subscribe',
      authenticate,
      asyncHandler(async (req: AuthRequest, res: Response) => {
        const { connectionId, eventTypes } = req.body;

        if (!connectionId || !Array.isArray(eventTypes)) {
          throw new ValidationError('connectionId and eventTypes array are required');
        }

        this.sseHandler.subscribe(connectionId, eventTypes);

        const response: ApiResponse = {
          success: true,
          data: { message: 'Subscribed successfully', eventTypes },
          timestamp: new Date().toISOString(),
        };

        res.json(response);
      })
    );

    // Advanced subscription management with filters
    this.app.post(
      '/api/events/subscribe/filtered',
      authenticate,
      asyncHandler(async (req: AuthRequest, res: Response) => {
        const { connectionId, eventType, filter } = req.body;

        if (!connectionId || !eventType) {
          throw new ValidationError('connectionId and eventType are required');
        }

        this.sseHandler.subscribeWithFilter(connectionId, eventType, filter);

        const response: ApiResponse = {
          success: true,
          data: { message: 'Subscribed with filter successfully', eventType, filter },
          timestamp: new Date().toISOString(),
        };

        res.json(response);
      })
    );

    // Get subscription details
    this.app.get(
      '/api/events/subscriptions/:connectionId',
      authenticate,
      asyncHandler(async (req: AuthRequest, res: Response) => {
        const connectionId = req.params.connectionId!;

        if (!connectionId) {
          throw new ValidationError('Connection ID is required');
        }

        const subscriptions = this.sseHandler.getSubscriptions(connectionId);

        const response: ApiResponse = {
          success: true,
          data: subscriptions,
          timestamp: new Date().toISOString(),
        };

        res.json(response);
      })
    );

    this.app.post(
      '/api/events/unsubscribe',
      authenticate,
      asyncHandler(async (req: AuthRequest, res: Response) => {
        const { connectionId, eventTypes } = req.body;

        if (!connectionId || !Array.isArray(eventTypes)) {
          throw new ValidationError('connectionId and eventTypes array are required');
        }

        this.sseHandler.unsubscribe(connectionId, eventTypes);

        const response: ApiResponse = {
          success: true,
          data: { message: 'Unsubscribed successfully', eventTypes },
          timestamp: new Date().toISOString(),
        };

        res.json(response);
      })
    );

    // SSE statistics endpoint
    this.app.get('/api/events/stats', authenticate, (req: Request, res: Response) => {
      const stats = this.sseHandler.getStats();

      const response: ApiResponse = {
        success: true,
        data: stats,
        timestamp: new Date().toISOString(),
      };

      res.json(response);
    });

    // SSE clients endpoint
    this.app.get('/api/events/clients', authenticate, (req: Request, res: Response) => {
      const clients = this.sseHandler.getClients();

      const response: ApiResponse = {
        success: true,
        data: clients,
        timestamp: new Date().toISOString(),
      };

      res.json(response);
    });

    // Disconnect SSE client
    this.app.delete(
      '/api/events/clients/:connectionId',
      authenticate,
      (req: Request, res: Response) => {
        const connectionId = req.params.connectionId!;
        if (!connectionId) {
          const response: ApiResponse = {
            success: false,
            error: {
              code: 'INVALID_REQUEST',
              message: 'Connection ID is required',
            },
            timestamp: new Date().toISOString(),
          };
          return res.status(400).json(response);
        }
        const disconnected = this.sseHandler.forceDisconnect(connectionId);

        const response: ApiResponse = {
          success: disconnected,
          data: {
            message: disconnected
              ? 'Client disconnected successfully'
              : 'Client not found or already disconnected',
          },
          timestamp: new Date().toISOString(),
        };

        return res.status(disconnected ? 200 : 404).json(response);
      }
    );

    // Event monitoring status
    this.app.get('/api/events/monitoring', authenticate, (req: Request, res: Response) => {
      const status = this.eventListener.getStatus();

      const response: ApiResponse = {
        success: true,
        data: status,
        timestamp: new Date().toISOString(),
      };

      res.json(response);
    });

    // Manually trigger flow deploy event
    this.app.post(
      '/api/events/trigger/deploy',
      authenticate,
      asyncHandler(async (req: AuthRequest, res: Response) => {
        const { flowId } = req.body;

        this.eventListener.onFlowDeploy(flowId);

        const response: ApiResponse = {
          success: true,
          data: { message: 'Flow deploy event triggered', flowId },
          timestamp: new Date().toISOString(),
        };

        res.json(response);
      })
    );

    // Node-RED proxy endpoints (optional - for direct API access)
    this.app.get(
      '/api/nodered/flows',
      authenticate,
      asyncHandler(async (req: AuthRequest, res: Response) => {
        const flows = await this.mcpServer.getNodeRedClient().getFlows();

        const response: ApiResponse = {
          success: true,
          data: flows,
          timestamp: new Date().toISOString(),
        };

        res.json(response);
      })
    );

    this.app.get(
      '/api/nodered/nodes',
      authenticate,
      asyncHandler(async (req: AuthRequest, res: Response) => {
        const nodes = await this.mcpServer.getNodeRedClient().getNodeTypes();

        const response: ApiResponse = {
          success: true,
          data: nodes,
          timestamp: new Date().toISOString(),
        };

        res.json(response);
      })
    );

    this.app.get(
      '/api/nodered/runtime',
      authenticate,
      asyncHandler(async (req: AuthRequest, res: Response) => {
        const runtime = await this.mcpServer.getNodeRedClient().getRuntimeInfo();

        const response: ApiResponse = {
          success: true,
          data: runtime,
          timestamp: new Date().toISOString(),
        };

        res.json(response);
      })
    );

    // MCP Server Discovery endpoint (for Claude.ai integration)
    this.app.get(
      '/.well-known/mcp-server',
      asyncHandler(async (req: Request, res: Response) => {
        const isClaudeMode = process.env.CLAUDE_COMPATIBLE_MODE === 'true';
        const authRequired = isClaudeAuthRequired();

        const serverInfo = {
          name: 'nodered-mcp-server',
          version: packageVersion,
          description: 'Node-RED MCP Server for flow and node management',
          protocolVersion: '2025-03-26',
          capabilities: {
            tools: {},
            resources: {},
            prompts: {},
            logging: {},
          },
          endpoints: {
            sse: `${req.protocol}://${req.get('host')}/sse`,
            jsonrpc: `${req.protocol}://${req.get('host')}/messages`,
            health: `${req.protocol}://${req.get('host')}/health`,
          },
          auth: {
            type: authRequired ? 'bearer' : 'none',
            required: authRequired,
            modes: isClaudeMode ? ['none', 'bearer', 'api-key'] : ['bearer', 'api-key'],
          },
          transport: {
            type: 'sse',
            version: '2025-03-26',
          },
          server: {
            vendor: 'nodered-mcp-sse',
            version: packageVersion,
            features: ['tools', 'resources', 'prompts', 'logging', 'streaming'],
          },
        };

        res.json(serverInfo);
      })
    );

    // MCP Server Info endpoint (alternative discovery)
    this.app.get(
      '/api/mcp/info',
      asyncHandler(async (req: Request, res: Response) => {
        const serverInfo = {
          jsonrpc: '2.0',
          result: {
            protocolVersion: '2025-03-26',
            capabilities: {
              tools: {},
              resources: {},
              prompts: {},
              logging: {},
            },
            serverInfo: {
              name: 'nodered-mcp-server',
              version: packageVersion,
              description: 'Node-RED MCP Server for flow and node management',
            },
          },
        };

        res.json(serverInfo);
      })
    );

    // Debugging endpoint for Claude connection testing
    this.app.get(
      '/debug/claude-connection',
      this.requireAuth,
      asyncHandler(async (req: Request, res: Response) => {
        const debugInfo = {
          server: {
            claudeMode: process.env.CLAUDE_COMPATIBLE_MODE === 'true',
            authRequired: isClaudeAuthRequired(),
            acceptAnyToken: process.env.ACCEPT_ANY_BEARER_TOKEN === 'true',
            fallbackEnabled: process.env.AUTH_FALLBACK_ENABLED === 'true',
            debugConnections: process.env.DEBUG_CLAUDE_CONNECTIONS === 'true',
          },
          request: {
            userAgent: req.get('User-Agent'),
            origin: req.get('Origin'),
            authorization: req.headers.authorization ? 'present' : 'missing',
            apiKey: req.headers['x-api-key'] ? 'present' : 'missing',
            headers: Object.keys(req.headers),
          },
          endpoints: {
            sse: `${req.protocol}://${req.get('host')}/sse`,
            health: `${req.protocol}://${req.get('host')}/health`,
            discovery: `${req.protocol}://${req.get('host')}/.well-known/mcp-server`,
          },
          nodeRed: {
            status: 'checking...',
          },
        };

        // Test Node-RED connection
        try {
          const healthResult = await this.mcpServer.getNodeRedClient().healthCheck();
          (debugInfo.nodeRed as any) = {
            status: 'connected',
            health: healthResult,
          };
        } catch (error) {
          (debugInfo.nodeRed as any) = {
            status: 'failed',
            error: error instanceof Error ? error.message : String(error),
          };
        }

        res.json(debugInfo);
      })
    );

    // Catch-all for undefined routes

    // Catch-all for undefined routes (Express 5 with path-to-regexp v8 requires named wildcard)
    this.app.use('/{*splat}', (req: Request, res: Response) => {
      const response: ApiResponse = {
        success: false,
        error: {
          code: 'NOT_FOUND',
          message: `Route ${req.method} ${req.originalUrl} not found`,
        },
        timestamp: new Date().toISOString(),
      };

      res.status(404).json(response);
    });
  }

  /**
   * Setup error handling middleware
   */
  private setupErrorHandling(): void {
    this.app.use(errorHandler);
  }

  /**
   * Start the Express server
   */
  async start(): Promise<void> {
    return new Promise((resolve, reject) => {
      try {
        const server = this.app.listen(this.config.port, this.config.host, () => {
          console.log(`Express server listening on http://${this.config.host}:${this.config.port}`);
          console.log(`Available endpoints:`);
          console.log(`  - Health: GET /health`);
          console.log(`  - API Info: GET /api/info`);
          console.log(`  - SSE Events: GET /api/events`);
          console.log(`  - SSE Stats: GET /api/events/stats`);
          console.log(`  - Node-RED Flows: GET /api/nodered/flows`);
          console.log(`  - Node-RED Nodes: GET /api/nodered/nodes`);
          console.log(`  - Node-RED Runtime: GET /api/nodered/runtime`);
          resolve();
        });

        server.on('error', error => {
          reject(error);
        });

        // Graceful shutdown
        process.on('SIGTERM', () => {
          console.log('SIGTERM received, shutting down gracefully');
          server.close(() => {
            console.log('Express server closed');
            this.sseHandler.destroy();
            process.exit(0);
          });
        });

        process.on('SIGINT', () => {
          console.log('SIGINT received, shutting down gracefully');
          server.close(() => {
            console.log('Express server closed');
            this.sseHandler.destroy();
            process.exit(0);
          });
        });
      } catch (error) {
        reject(error);
      }
    });
  }

  /**
   * Get Express app instance
   */
  getApp(): express.Application {
    return this.app;
  }

  /**
   * Send system information via SSE
   */
  sendSystemInfo(): void {
    this.mcpServer
      .getNodeRedClient()
      .healthCheck()
      .then(health => {
        this.sseHandler.sendSystemInfo({
          nodeRedStatus: health.healthy ? 'connected' : 'error',
          activeFlows: health.details?.flowCount || 0,
          totalNodes: health.details?.nodeCount || 0,
        });
      })
      .catch(error => {
        console.error('Failed to get Node-RED health for SSE:', error);
        this.sseHandler.sendError('Failed to get Node-RED status', undefined, 'system-monitor');
      });
  }

  /**
   * Start system monitoring (send periodic updates via SSE)
   */
  startSystemMonitoring(intervalMs = 30000): void {
    this.monitoringInterval = setInterval(() => {
      this.sendSystemInfo();
    }, intervalMs);
    this.eventListener.startEventMonitoring();
  }

  /**
   * Stop system monitoring
   */
  stopSystemMonitoring(): void {
    if (this.monitoringInterval) {
      clearInterval(this.monitoringInterval);
      this.monitoringInterval = null;
    }
    this.eventListener.stopEventMonitoring();
  }

  /**
   * Get event listener status
   */
  getEventListenerStatus(): { isMonitoring: boolean; lastEventTimestamp: number } {
    return this.eventListener.getStatus();
  }
}
