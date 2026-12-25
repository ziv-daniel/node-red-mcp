/**
 * What subscribers are told for the messages Node-RED sends on /comms. The
 * messages are copied from a real Node-RED; the MCP client and server are real.
 */

import { Client } from '@modelcontextprotocol/client';
import {
  EventsClientExtension,
  type EventSubscription,
} from '@modelcontextprotocol/client/ext/events';
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { NodeRedEvents } from './nodered-events.js';

const error = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  level: 20,
  id: 'fn1',
  type: 'function',
  msg: 'boom',
  z: 'tab1',
  name: 'My function',
  path: 'tab1',
  format: 'string[4]',
  ...over,
});

describe('NodeRedEvents', () => {
  let events: NodeRedEvents;
  let client: Client;
  let subscriber: EventsClientExtension;
  const subscriptions: EventSubscription[] = [];

  /** Subscribe and collect the payloads that arrive. */
  const collect = async (name: string, args = {}): Promise<Record<string, unknown>[]> => {
    const seen: Record<string, unknown>[] = [];
    const subscription = await subscriber.subscribe({ name, arguments: args, delivery: 'push' });
    subscriptions.push(subscription);
    void (async () => {
      for await (const event of subscription) seen.push(event.data);
    })();
    return seen;
  };

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    events = new NodeRedEvents();
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    serveStdio(
      () => new McpServer({ name: 'test', version: '1.0.0' }, { extensions: [events.extension] }),
      { transport: serverSide }
    );
    subscriber = new EventsClientExtension();
    client = new Client(
      { name: 'test-client', version: '1.0.0' },
      { versionNegotiation: { mode: { pin: '2026-07-28' } }, extensions: [subscriber] }
    );
    await client.connect(clientSide);
  });

  afterEach(async () => {
    events.stop();
    await Promise.all(subscriptions.splice(0).map(subscription => subscription.cancel()));
    await client.close();
    vi.useRealTimers();
  });

  it('reports an error with where it happened', async () => {
    const seen = await collect('flow.error');

    events.handle('debug', error());

    await vi.waitFor(() =>
      expect(seen).toEqual([
        {
          flowId: 'tab1',
          nodeId: 'fn1',
          nodeName: 'My function',
          nodeType: 'function',
          message: 'boom',
          count: 1,
        },
      ])
    );
  });

  it('ignores warnings and debug output', async () => {
    const seen = await collect('flow.error');

    events.handle('debug', error({ level: 30, id: 'warned' }));
    events.handle('debug', { id: 'debug1', z: 'tab1', msg: 'hello', format: 'string[5]' });
    events.handle('debug', error({ id: 'failed' }));

    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0]).toMatchObject({ nodeId: 'failed' });
  });

  it('reads the message of a thrown error, and cuts a long one', async () => {
    const seen = await collect('flow.error');
    const thrown = { __enc__: true, type: 'error', data: { name: 'Error', message: 'thrown' } };

    events.handle('debug', error({ id: 'a', msg: JSON.stringify(thrown) }));
    events.handle('debug', error({ id: 'b', msg: 'x'.repeat(2000) }));

    await vi.waitFor(() => expect(seen).toHaveLength(2));
    expect(seen.map(({ message }) => message)).toEqual(['thrown', 'x'.repeat(500)]);
  });

  it('names the tab and the editor node for an error inside a subflow', async () => {
    const seen = await collect('flow.error', { flowId: 'tab1' });

    events.handle(
      'debug',
      error({ id: 'generated', _alias: 'inner', z: 'instance', path: 'tab1/instance' })
    );

    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0]).toMatchObject({ flowId: 'tab1', nodeId: 'inner' });
  });

  it('sends a subscriber only the flow they asked for', async () => {
    const seen = await collect('flow.error', { flowId: 'tab2' });

    events.handle('debug', error());
    events.handle('debug', error({ id: 'fn2', z: 'tab2', path: 'tab2' }));

    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0]).toMatchObject({ flowId: 'tab2', nodeId: 'fn2' });
  });

  it('sends a node that keeps failing once a minute, with a count', async () => {
    const seen = await collect('flow.error');
    const counts = (): unknown[] => seen.map(({ count }) => count);

    for (let i = 0; i < 100; i++) events.handle('debug', error({ msg: `boom ${i}` }));
    await vi.waitFor(() => expect(counts()).toEqual([1]));

    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(counts()).toEqual([1, 99]));
    expect(seen[1]).toMatchObject({ message: 'boom 99' });

    // Quiet for a whole window: the next error is reported at once again.
    await vi.advanceTimersByTimeAsync(60_000);
    events.handle('debug', error());
    await vi.waitFor(() => expect(counts()).toEqual([1, 99, 1]));
  });

  it('reports a deploy, and whether the flows run', async () => {
    const seen = await collect('deploy.finished');

    events.handle('notification/runtime-state', { state: 'stop', deploy: true });
    events.handle('notification/runtime-state', { state: 'start', deploy: true });
    events.handle('notification/runtime-deploy', { revision: 'r1' });
    events.handle('notification/runtime-state', { state: 'stop', deploy: true });
    events.handle('notification/runtime-state', {
      state: 'stop',
      error: 'missing-types',
      types: ['missing-type'],
    });
    events.handle('notification/runtime-deploy', { revision: 'r2' });

    await vi.waitFor(() =>
      expect(seen).toEqual([
        { revision: 'r1', flowsRunning: true, missingNodeTypes: [] },
        { revision: 'r2', flowsRunning: false, missingNodeTypes: ['missing-type'] },
      ])
    );
  });

  it('keeps the run state when a message only clears a warning', async () => {
    const seen = await collect('deploy.finished');

    events.handle('notification/runtime-state', {});
    events.handle('notification/runtime-deploy', { revision: 'r1' });
    events.handle('notification/runtime-state', { state: 'stop' });
    events.handle('notification/runtime-state', {});
    events.handle('notification/runtime-deploy', { revision: 'r2' });

    await vi.waitFor(() =>
      expect(seen.map(({ flowsRunning }) => flowsRunning)).toEqual([true, false])
    );
  });
});
