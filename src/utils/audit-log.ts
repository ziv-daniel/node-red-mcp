/**
 * Security audit log.
 *
 * Writes one JSON object per line to stdout with `"audit": true`, so a log
 * shipper (e.g. Filebeat with a JSON decoder) can route audit events to their
 * own index. Only an allowlist of fields is ever written, so secrets, tokens,
 * passphrases, Node-RED credentials and tool arguments cannot end up here by
 * accident.
 *
 * Noise is bounded: each (event, client IP) pair may write a fixed number of
 * lines per window, with a global cap on top. Suppressed lines are counted and
 * reported once per window as an `audit.suppressed` event.
 */

import { isIP } from 'net';

import type { Request } from 'express';

export type AuditOutcome = 'success' | 'failure' | 'info';

/** Fields an audit event may carry. Anything else is dropped. */
export interface AuditFields {
  outcome?: AuditOutcome | undefined;
  reason?: string | undefined;
  client_id?: string | undefined;
  user_id?: string | undefined;
  auth_method?: string | undefined;
  tool?: string | undefined;
  duration_ms?: number | undefined;
  http_status?: number | undefined;
  method?: string | undefined;
  path?: string | undefined;
  grant_type?: string | undefined;
  token_type_hint?: string | undefined;
  redirect_origin?: string | undefined;
  suppressed_count?: number | undefined;
  suppressed_event?: string | undefined;
}

const ALLOWED_FIELDS: readonly (keyof AuditFields)[] = [
  'outcome',
  'reason',
  'client_id',
  'user_id',
  'auth_method',
  'tool',
  'duration_ms',
  'http_status',
  'method',
  'path',
  'grant_type',
  'token_type_hint',
  'redirect_origin',
  'suppressed_count',
  'suppressed_event',
];

export interface AuditRequestContext {
  client_ip: string;
  ip_source: 'cf-connecting-ip' | 'x-forwarded-for' | 'peer';
  peer_ip: string;
  user_agent?: string;
  request_id?: string;
}

export type AuditSink = (line: string) => void;

export interface AuditLoggerOptions {
  sink?: AuditSink;
  now?: () => number;
  windowMs?: number;
  maxPerKey?: number;
  maxPerWindow?: number;
  maxKeys?: number;
}

const MAX_STRING_LENGTH = 200;
const SERVICE_NAME = 'node-red-mcp';

/** Strip control characters and cap length so a value can't forge lines. */
export function sanitizeAuditValue(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, MAX_STRING_LENGTH);
}

function firstHeader(req: Request, name: string): string | undefined {
  const raw = req.headers[name];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' ? value : undefined;
}

/**
 * Work out who sent the request. The service runs behind a Cloudflare tunnel,
 * so CF-Connecting-IP is the real client; X-Forwarded-For is the next best.
 * Both are client-controlled when the server is reached directly, so the
 * socket peer is always logged next to them.
 */
export function getAuditRequestContext(req: Request): AuditRequestContext {
  const peerIp = sanitizeAuditValue(req.ip ?? req.socket.remoteAddress ?? 'unknown');

  let clientIp = peerIp;
  let source: AuditRequestContext['ip_source'] = 'peer';

  const cfIp = firstHeader(req, 'cf-connecting-ip')?.trim();
  if (cfIp && isIP(cfIp)) {
    clientIp = cfIp;
    source = 'cf-connecting-ip';
  } else {
    const forwarded = firstHeader(req, 'x-forwarded-for')?.split(',')[0]?.trim();
    if (forwarded && isIP(forwarded)) {
      clientIp = forwarded;
      source = 'x-forwarded-for';
    }
  }

  const context: AuditRequestContext = {
    client_ip: clientIp,
    ip_source: source,
    peer_ip: peerIp,
  };

  const userAgent = firstHeader(req, 'user-agent');
  if (userAgent) context.user_agent = sanitizeAuditValue(userAgent);

  const requestId = (req as Request & { requestId?: unknown }).requestId;
  if (typeof requestId === 'string') context.request_id = sanitizeAuditValue(requestId);

  return context;
}

/** Path without query string or fragment, which may carry codes or state. */
export function auditPath(req: Request): string {
  const raw = req.originalUrl || req.url || '';
  return sanitizeAuditValue(raw.split(/[?#]/)[0] ?? '');
}

/** Origin of a URL, or undefined when it isn't a valid URL. */
export function auditOrigin(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return sanitizeAuditValue(new URL(url).origin);
  } catch {
    return undefined;
  }
}

function defaultSink(line: string): void {
  process.stdout.write(`${line}\n`);
}

function pickFields(fields: AuditFields): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  for (const key of ALLOWED_FIELDS) {
    const value = fields[key];
    if (typeof value === 'string') {
      if (value.length > 0) out[key] = sanitizeAuditValue(value);
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      out[key] = value;
    }
  }
  return out;
}

export class AuditLogger {
  private sink: AuditSink;
  private readonly now: () => number;
  private readonly windowMs: number;
  private readonly maxPerKey: number;
  private readonly maxPerWindow: number;
  private readonly maxKeys: number;

  private windowStart: number;
  private windowTotal = 0;
  private perKey = new Map<string, number>();
  private suppressed = new Map<string, { event: string; client_ip: string; count: number }>();

  constructor(options: AuditLoggerOptions = {}) {
    this.sink = options.sink ?? defaultSink;
    this.now = options.now ?? Date.now;
    this.windowMs = options.windowMs ?? 60_000;
    this.maxPerKey = options.maxPerKey ?? 30;
    this.maxPerWindow = options.maxPerWindow ?? 600;
    this.maxKeys = options.maxKeys ?? 5_000;
    this.windowStart = this.now();
  }

  setSink(sink: AuditSink): void {
    this.sink = sink;
  }

  /** Record an event tied to an HTTP request. */
  logRequest(req: Request, event: string, fields: AuditFields = {}): void {
    this.log(event, fields, getAuditRequestContext(req));
  }

  /** Record an event. Returns false when it was suppressed by the rate limit. */
  log(event: string, fields: AuditFields = {}, context?: AuditRequestContext): boolean {
    this.rollWindow();

    const clientIp = context?.client_ip ?? 'none';
    const safeEvent = sanitizeAuditValue(event);
    let key = `${safeEvent}|${clientIp}`;
    if (!this.perKey.has(key) && this.perKey.size >= this.maxKeys) {
      key = `${safeEvent}|*`;
    }

    const keyCount = this.perKey.get(key) ?? 0;
    if (keyCount >= this.maxPerKey || this.windowTotal >= this.maxPerWindow) {
      const entry = this.suppressed.get(key);
      if (entry) {
        entry.count += 1;
      } else if (this.suppressed.size < this.maxKeys) {
        this.suppressed.set(key, { event: safeEvent, client_ip: clientIp, count: 1 });
      }
      return false;
    }

    this.perKey.set(key, keyCount + 1);
    this.windowTotal += 1;
    this.emit(safeEvent, pickFields(fields), context);
    return true;
  }

  /** Emit summaries for suppressed events and start a new window. */
  flush(): void {
    const pending = [...this.suppressed.values()];
    this.suppressed.clear();
    this.perKey.clear();
    this.windowTotal = 0;
    this.windowStart = this.now();
    for (const entry of pending) {
      this.emit(
        'audit.suppressed',
        { suppressed_event: entry.event, suppressed_count: entry.count, outcome: 'info' },
        entry.client_ip === 'none' ? undefined : { client_ip: entry.client_ip }
      );
    }
  }

  private rollWindow(): void {
    if (this.now() - this.windowStart >= this.windowMs) this.flush();
  }

  private emit(
    event: string,
    fields: Record<string, string | number>,
    context?: Partial<AuditRequestContext>
  ): void {
    const record = {
      audit: true,
      '@timestamp': new Date(this.now()).toISOString(),
      service: SERVICE_NAME,
      event,
      ...fields,
      ...(context ?? {}),
    };
    try {
      this.sink(JSON.stringify(record));
    } catch {
      // Audit logging must never break request handling.
    }
  }
}

const isTestEnv = process.env.NODE_ENV === 'test' || process.env.VITEST === 'true';

/** Shared audit logger. Silent under tests unless a sink is set. */
export const auditLog = new AuditLogger(isTestEnv ? { sink: () => undefined } : {});

// Report suppressed counts even when traffic stops.
const flushTimer = setInterval(() => auditLog.flush(), 60_000);
flushTimer.unref();
