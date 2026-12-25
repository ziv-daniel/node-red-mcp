/**
 * The same server answers clients of the 2025 protocols and of 2026-07-28, over
 * HTTP and stdio. Uses the real MCP client and a local stand-in for Node-RED.
 */

import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { EVENTS_EXTENSION_ID } from '@modelcontextprotocol/client/ext/events';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { ExpressApp } from './express-app.js';
import { McpNodeRedServer } from './mcp-server.js';

const MODERN = '2026-07-28';
const basic = (name: string): string =>
  `Basic ${Buffer.from(`${name}:${name}-test`).toString('base64')}`;
const listen = async (server: HttpServer): Promise<string> => {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};
const stop = (server: HttpServer): Promise<unknown> => {
  server.closeAllConnections();
  return new Promise(resolve => server.close(resolve));
};

describe('protocol versions', () => {
  let nodeRed: HttpServer;
  let nodeRedUrl: string;
  let callers: string[];
  let mcp: McpNodeRedServer;
  const clients: Client[] = [];

  const newClient = (modern: boolean): Client => {
    const client = new Client(
      { name: 'test-client', version: '1.0.0' },
      {
        capabilities: { elicitation: {} },
        versionNegotiation: { mode: modern ? { pin: MODERN } : 'legacy' },
      }
    );
    clients.push(client);
    return client;
  };
  const flowLabels = async (client: Client): Promise<string> =>
    JSON.stringify((await client.callTool({ name: 'get_flows', arguments: {} })).content);

  beforeEach(async () => {
    vi.spyOn(console, 'log').mockReturnValue();
    callers = [];
    nodeRed = createServer((req, res) => {
      const who = Buffer.from((req.headers.authorization ?? '').slice(6), 'base64')
        .toString()
        .split(':')[0];
      callers.push(who ?? '');
      const flows = [{ id: `tab-${who}`, type: 'tab', label: `${who} flow` }];
      const isV2 = req.headers['node-red-api-version'] === 'v2';
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(isV2 ? { rev: 'r1', flows } : flows));
    });
    nodeRedUrl = await listen(nodeRed);
    vi.stubEnv('NODERED_URL', nodeRedUrl);
    vi.stubEnv('NODERED_USERNAME', 'server');
    vi.stubEnv('NODERED_PASSWORD', 'server-test');
    vi.stubEnv('NODERED_API_TOKEN', '');
    vi.stubEnv('JWT_SECRET', 'test-secret-key-minimum-32-chars-xxxx');
    vi.stubEnv('MCP_USERNAME', 'caller');
    vi.stubEnv('MCP_PASSWORD', 'caller-test');
    mcp = new McpNodeRedServer();
  });

  afterEach(async () => {
    await Promise.all(clients.splice(0).map(client => client.close()));
    await mcp.stop();
    await stop(nodeRed);
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  describe('over HTTP', () => {
    let app: ExpressApp;
    let http: HttpServer;
    let url: string;

    const connect = async (modern: boolean, authorization: string): Promise<Client> => {
      const client = newClient(modern);
      await client.connect(
        new StreamableHTTPClientTransport(new URL('/mcp', url), {
          requestInit: { headers: { Authorization: authorization } },
        })
      );
      return client;
    };

    /** Accept any Bearer token as an OAuth sign-in with that Node-RED login. */
    const allowOAuthCallers = (): void => {
      const { oauthServer } = app as unknown as {
        oauthServer: {
          validateToken: (token: string) => unknown;
          getNodeRedCredentials: (id: string) => unknown;
        };
      };
      vi.spyOn(oauthServer, 'validateToken').mockImplementation(token => ({
        clientId: 'client',
        userId: token,
        scopes: [],
        credentialId: token,
      }));
      vi.spyOn(oauthServer, 'getNodeRedCredentials').mockImplementation(id => ({
        url: nodeRedUrl,
        authType: 'basic',
        username: id,
        password: `${id}-test`,
      }));
    };

    beforeEach(async () => {
      app = new ExpressApp(mcp);
      http = createServer(app.getApp());
      url = await listen(http);
    });

    afterEach(() => stop(http));

    it.each([
      ['2026-07-28', true, 'modern'],
      ['a 2025 protocol', false, 'legacy'],
    ])('serves a client that speaks %s', async (_name, modern, era) => {
      const client = await connect(modern, basic('caller'));

      expect(client.getProtocolEra()).toBe(era);
      expect((await client.listTools()).tools).toHaveLength((await mcp.listTools()).tools.length);
      expect((await client.listPrompts()).prompts.length).toBeGreaterThan(0);
      expect((await client.listResources()).resources.length).toBeGreaterThan(0);
      expect(await flowLabels(client)).toContain('server flow');
    });

    it('lets a client find out that it may use 2026-07-28', async () => {
      const client = new Client(
        { name: 'test-client', version: '1.0.0' },
        { versionNegotiation: { mode: 'auto' } }
      );
      clients.push(client);
      await client.connect(
        new StreamableHTTPClientTransport(new URL('/mcp', url), {
          requestInit: { headers: { Authorization: basic('caller') } },
        })
      );

      expect(client.getProtocolEra()).toBe('modern');
    });

    it.each([
      ['no login', undefined],
      ['a wrong login', basic('stranger')],
    ])('refuses a 2026-07-28 request with %s', async (_name, authorization) => {
      const res = await fetch(new URL('/mcp', url), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'MCP-Protocol-Version': MODERN,
          'Mcp-Method': 'tools/list',
          ...(authorization ? { Authorization: authorization } : {}),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });

      expect(res.status).toBe(401);
      expect(callers).toEqual([]);
    });

    it('runs overlapping 2026-07-28 calls with each caller’s own Node-RED login', async () => {
      allowOAuthCallers();
      const [alice, bob] = await Promise.all([
        connect(true, 'Bearer alice'),
        connect(true, 'Bearer bob'),
      ]);

      const [aliceFlows, bobFlows] = await Promise.all([flowLabels(alice), flowLabels(bob)]);

      expect(aliceFlows).toContain('alice flow');
      expect(bobFlows).toContain('bob flow');
      expect(new Set(callers)).toEqual(new Set(['alice', 'bob']));
    });

    it.each([
      ['no events unless MCP_EVENTS is set', undefined, basic('caller'), false],
      ['events when MCP_EVENTS is set', 'true', basic('caller'), true],
      ['no events to a caller with their own Node-RED login', 'true', 'Bearer alice', false],
    ])('offers %s', async (_name, setting, authorization, offered) => {
      vi.stubEnv('MCP_EVENTS', setting);
      await stop(http);
      app = new ExpressApp(new McpNodeRedServer());
      http = createServer(app.getApp());
      url = await listen(http);
      if (authorization.startsWith('Bearer ')) allowOAuthCallers();

      const client = await connect(true, authorization);

      expect(EVENTS_EXTENSION_ID in (client.getServerCapabilities()?.extensions ?? {})).toBe(
        offered
      );
      const list = client.request({ method: 'events/list', params: {} }, z.any());
      if (offered) {
        expect((await list).events.map(({ name }: { name: string }) => name)).toEqual([
          'flow.error',
          'deploy.finished',
          'node.disconnected',
          'node.reconnected',
        ]);
      } else {
        await expect(list).rejects.toThrow('Method not found');
      }
    });
  });

  describe('over stdio', () => {
    const connect = async (modern: boolean): Promise<Client> => {
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      serveStdio(() => mcp.createServer(), { transport: serverSide });
      const client = newClient(modern);
      client.setRequestHandler('elicitation/create', () => ({
        action: 'accept',
        content: { flowId: 'tab-server' },
      }));
      await client.connect(clientSide);
      return client;
    };

    it.each([
      ['2026-07-28', true, 'modern'],
      ['a 2025 protocol', false, 'legacy'],
    ])('serves a client that speaks %s', async (_name, modern, era) => {
      const client = await connect(modern);

      expect(client.getProtocolEra()).toBe(era);
      expect(await flowLabels(client)).toContain('server flow');
    });

    it('asks the connected client for a missing flow', async () => {
      const client = await connect(false);

      const result = await client.callTool({ name: 'get_flow', arguments: {} });

      expect(JSON.stringify(result.content)).toContain('server flow');
    });
  });
});
