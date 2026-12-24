import { readFileSync } from 'node:fs';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { McpNodeRedServer } from './server/mcp-server.js';
import { packageVersion } from './version.js';

describe('reported version', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('matches package.json', () => {
    const manifest = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8')
    ) as { version: string };
    expect(packageVersion).toBe(manifest.version);
  });

  it('is what an MCP client is told when it connects', async () => {
    vi.stubEnv('MCP_SERVER_VERSION', undefined);
    const mcp = new McpNodeRedServer();
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await (mcp as unknown as { server: Server }).server.connect(serverSide);
    const client = new Client({ name: 'version-test', version: '0.0.0' });
    await client.connect(clientSide);

    expect(client.getServerVersion()?.version).toBe(packageVersion);

    await client.close();
    await mcp.stop();
  });
});
