/**
 * Every signed-in call reaches Node-RED with the caller's own login, also when
 * calls from different people overlap. Uses a real client and a local stand-in
 * for Node-RED that records who made each request.
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { NodeRedCredentials } from '../types/oauth.js';

import { McpNodeRedServer } from './mcp-server.js';

const basic = (name: string): string =>
  `Basic ${Buffer.from(`${name}:${name}-test`).toString('base64')}`;
const people = new Map(['server', 'alice', 'bob'].map(name => [basic(name), name]));

describe('per-request Node-RED login', () => {
  let nodeRed: Server;
  let url: string;
  let seen: { path: string; who: string }[];
  let held: { path: string; release: () => void }[];
  let hold: boolean;
  let mcp: McpNodeRedServer;

  const login = (name: string): NodeRedCredentials => ({
    url,
    authType: 'basic',
    username: name,
    password: `${name}-test`,
  });
  const callers = (): string[] => [...new Set(seen.map(({ who }) => who))];
  const heldFor = (path: string) => vi.waitUntil(() => held.find(h => h.path.startsWith(path)));

  beforeEach(async () => {
    seen = [];
    held = [];
    hold = false;
    nodeRed = createServer((req, res) => {
      const path = req.url ?? '';
      const who = people.get(req.headers.authorization ?? '') ?? 'unknown';
      seen.push({ path, who });
      const answer = (): void => {
        const tab = { id: `tab-${who}`, type: 'tab', label: `${who} flow` };
        const isV2 = req.headers['node-red-api-version'] === 'v2';
        const flows = isV2 ? { rev: 'r1', flows: [tab] } : [tab];
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(path === '/flows' ? flows : { version: '4.0.0' }));
      };
      if (hold) held.push({ path, release: answer });
      else answer();
    });
    await new Promise<void>(resolve => nodeRed.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(nodeRed.address() as AddressInfo).port}`;
    vi.stubEnv('NODERED_URL', url);
    vi.stubEnv('NODERED_USERNAME', 'server');
    vi.stubEnv('NODERED_PASSWORD', 'server-test');
    vi.stubEnv('NODERED_API_TOKEN', '');
    mcp = new McpNodeRedServer();
  });

  afterEach(async () => {
    await mcp.stop();
    vi.unstubAllEnvs();
    nodeRed.closeAllConnections();
    await new Promise(resolve => nodeRed.close(resolve));
  });

  it('keeps overlapping calls on their own login', async () => {
    hold = true;
    const alice = mcp.callToolPublic('get_flows', {}, login('alice'));
    const aliceFlows = await heldFor('/flows');
    const bob = mcp.callToolPublic('get_settings', {}, login('bob'));
    const bobSettings = await heldFor('/settings');
    // Alice's next request goes out while Bob's call is still open.
    hold = false;
    aliceFlows?.release();
    await alice;
    bobSettings?.release();
    await bob;

    expect(seen.filter(r => r.path.startsWith('/flows')).length).toBeGreaterThan(1);
    for (const { path, who } of seen) {
      expect(`${path} ${who}`).toBe(`${path} ${path.startsWith('/flows') ? 'alice' : 'bob'}`);
    }
  });

  it('leaves no login behind after overlapping calls', async () => {
    hold = true;
    const alice = mcp.callToolPublic('get_settings', {}, login('alice'));
    const aliceSettings = await heldFor('/settings');
    const bob = mcp.callToolPublic('get_flows', {}, login('bob'));
    const bobFlows = await heldFor('/flows');
    hold = false;
    aliceSettings?.release();
    await alice;
    bobFlows?.release();
    await bob;

    seen.length = 0;
    await mcp.callToolPublic('get_settings', {});
    expect(callers()).toEqual(['server']);
  });

  it('lists and reads resources with the caller login', async () => {
    const { resources } = await mcp.listResources(login('alice'));
    await mcp.readResource('nodered://flows', login('alice'));

    expect(callers()).toEqual(['alice']);
    expect(JSON.stringify(resources)).toContain('alice flow');
  });

  it('searches with the caller login and does not share results between people', async () => {
    const search = async (name?: string): Promise<string> =>
      JSON.stringify(
        await mcp.callToolPublic(
          'semantic_search_flows',
          { query: 'flow' },
          name ? login(name) : undefined
        )
      );

    expect(await search()).toContain('server flow');
    expect(await search('alice')).toContain('alice flow');
    const bobResult = await search('bob');
    expect(bobResult).toContain('bob flow');
    expect(bobResult).not.toMatch(/server flow|alice flow/);
  });
});
