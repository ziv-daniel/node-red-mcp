import type { Request } from 'express';
import { describe, it, expect } from 'vitest';

import {
  AuditLogger,
  auditOrigin,
  auditPath,
  getAuditRequestContext,
  sanitizeAuditValue,
} from './audit-log.js';

function fakeRequest(
  headers: Record<string, string | string[]> = {},
  extra: Record<string, unknown> = {}
): Request {
  return {
    headers,
    ip: '10.0.0.2',
    socket: { remoteAddress: '10.0.0.2' },
    originalUrl: '/authorize?code=secret-code&state=s',
    url: '/authorize?code=secret-code&state=s',
    ...extra,
  } as unknown as Request;
}

function makeLogger(options: Partial<ConstructorParameters<typeof AuditLogger>[0]> = {}) {
  const lines: string[] = [];
  let now = Date.parse('2026-12-12T20:00:00.000Z');
  const logger = new AuditLogger({
    sink: line => lines.push(line),
    now: () => now,
    ...options,
  });
  return {
    logger,
    lines,
    events: () => lines.map(l => JSON.parse(l) as Record<string, unknown>),
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe('AuditLogger', () => {
  it('writes one JSON line per event with audit, timestamp, service and event', () => {
    const { logger, events } = makeLogger();
    logger.log('oauth.authorize', { outcome: 'success', client_id: 'claude' });
    expect(events()).toEqual([
      {
        audit: true,
        '@timestamp': '2026-12-12T20:00:00.000Z',
        service: 'node-red-mcp',
        event: 'oauth.authorize',
        outcome: 'success',
        client_id: 'claude',
      },
    ]);
  });

  it('drops fields that are not on the allowlist', () => {
    const { logger, lines } = makeLogger();
    const fields = {
      outcome: 'failure',
      password: 'hunter2-should-not-appear',
      token: 'tok-should-not-appear',
      owner_secret: 'secret-should-not-appear',
    } as unknown as Parameters<AuditLogger['log']>[1];
    logger.log('oauth.authorize', fields);
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toMatch(/should-not-appear/);
  });

  it('strips control characters so a value cannot forge a second line', () => {
    const { logger, lines } = makeLogger();
    logger.log('oauth.authorize', { client_id: 'a\n{"audit":true,"event":"forged"}' });
    expect(lines).toHaveLength(1);
    expect(lines[0]?.split('\n')).toHaveLength(1);
  });

  it('caps long values', () => {
    expect(sanitizeAuditValue('x'.repeat(500))).toHaveLength(200);
  });

  it('rate-limits each event and client IP pair, then reports the suppressed count', () => {
    const { logger, events, advance } = makeLogger({ maxPerKey: 3, windowMs: 1000 });
    const ctx = { client_ip: '198.51.100.1', ip_source: 'peer' as const, peer_ip: '198.51.100.1' };
    for (let i = 0; i < 10; i++) logger.log('http.unauthorized', { outcome: 'failure' }, ctx);
    // A different IP still gets through
    logger.log('http.unauthorized', { outcome: 'failure' }, { ...ctx, client_ip: '198.51.100.2' });
    expect(events()).toHaveLength(4);

    advance(1000);
    logger.log('http.unauthorized', { outcome: 'failure' }, ctx);
    const all = events();
    const summary = all.find(e => e.event === 'audit.suppressed');
    expect(summary).toMatchObject({
      suppressed_event: 'http.unauthorized',
      suppressed_count: 7,
      client_ip: '198.51.100.1',
    });
    expect(all.at(-1)?.event).toBe('http.unauthorized');
  });

  it('applies a global cap per window', () => {
    const { logger, events } = makeLogger({ maxPerKey: 100, maxPerWindow: 5 });
    for (let i = 0; i < 20; i++) {
      logger.log(
        'oauth.authorize.view',
        {},
        { client_ip: `192.0.2.${i}`, ip_source: 'peer', peer_ip: '10.0.0.1' }
      );
    }
    expect(events()).toHaveLength(5);
    logger.flush();
    expect(events().filter(e => e.event === 'audit.suppressed')).toHaveLength(15);
  });

  it('bounds the number of tracked keys', () => {
    const { logger, events } = makeLogger({ maxPerKey: 1, maxKeys: 2 });
    for (let i = 0; i < 10; i++) {
      logger.log('x', {}, { client_ip: `192.0.2.${i}`, ip_source: 'peer', peer_ip: 'p' });
    }
    // Two tracked IPs plus one shared overflow key, each allowed once
    expect(events()).toHaveLength(3);
  });

  it('never throws when the sink fails', () => {
    const logger = new AuditLogger({
      sink: () => {
        throw new Error('disk full');
      },
    });
    expect(() => logger.log('oauth.authorize', {})).not.toThrow();
  });
});

describe('getAuditRequestContext', () => {
  it('prefers CF-Connecting-IP and keeps the socket peer', () => {
    const ctx = getAuditRequestContext(
      fakeRequest({
        'cf-connecting-ip': '203.0.113.9',
        'x-forwarded-for': '198.51.100.4, 10.0.0.1',
        'user-agent': 'Claude-User',
      })
    );
    expect(ctx).toMatchObject({
      client_ip: '203.0.113.9',
      ip_source: 'cf-connecting-ip',
      peer_ip: '10.0.0.2',
      user_agent: 'Claude-User',
    });
  });

  it('falls back to the first X-Forwarded-For address', () => {
    const ctx = getAuditRequestContext(
      fakeRequest({ 'x-forwarded-for': '198.51.100.4, 10.0.0.1' })
    );
    expect(ctx).toMatchObject({ client_ip: '198.51.100.4', ip_source: 'x-forwarded-for' });
  });

  it('ignores header values that are not IP addresses', () => {
    const ctx = getAuditRequestContext(
      fakeRequest({ 'cf-connecting-ip': 'not-an-ip', 'x-forwarded-for': '<script>' })
    );
    expect(ctx).toMatchObject({ client_ip: '10.0.0.2', ip_source: 'peer' });
  });

  it('includes the request id when present', () => {
    const ctx = getAuditRequestContext(fakeRequest({}, { requestId: 'req-1' }));
    expect(ctx.request_id).toBe('req-1');
  });
});

describe('auditPath and auditOrigin', () => {
  it('drops the query string from paths', () => {
    expect(auditPath(fakeRequest())).toBe('/authorize');
  });

  it('keeps only the origin of a URL', () => {
    expect(auditOrigin('https://claude.ai/api/mcp/auth_callback?x=1')).toBe('https://claude.ai');
    expect(auditOrigin('not a url')).toBeUndefined();
    expect(auditOrigin(undefined)).toBeUndefined();
  });
});
