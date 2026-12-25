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

const flows = [
  { id: 'tab1', type: 'tab' },
  { id: 'tab2', type: 'tab' },
  { id: 'in', type: 'mqtt in', name: 'Listen', z: 'tab1' },
  { id: 'out', type: 'mqtt out', name: '', z: 'tab1' },
  { id: 'far', type: 'mqtt in', name: 'Far', z: 'tab2' },
  { id: 'instance', type: 'subflow:sub', z: 'tab2' },
  { id: 'inner', type: 'mqtt in', name: 'Inner', z: 'sub' },
];
const DOWN = { fill: 'red', shape: 'ring', text: 'node-red:common.status.disconnected' };
const CONNECTING = { fill: 'yellow', shape: 'ring', text: 'node-red:common.status.connecting' };
const UP = { fill: 'green', shape: 'dot', text: 'node-red:common.status.connected' };

describe('NodeRedEvents', () => {
  let events: NodeRedEvents;
  let nodeRedAnswers: boolean;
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
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true });
    nodeRedAnswers = true;
    events = new NodeRedEvents(() =>
      nodeRedAnswers ? Promise.resolve(flows) : Promise.reject(new Error('down'))
    );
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

  describe('connections', () => {
    const status = (data: object, ...ids: string[]): void =>
      ids.forEach(id => events.handle(`status/${id}`, data));

    it('reports nodes that lose their connection together once for each flow', async () => {
      const seen = await collect('node.disconnected');

      status(DOWN, 'in', 'out', 'far', 'instance-inner');
      await vi.advanceTimersByTimeAsync(10_000);

      await vi.waitFor(() =>
        expect(seen).toEqual([
          {
            flowId: 'tab1',
            nodes: [
              { nodeId: 'in', nodeName: 'Listen', nodeType: 'mqtt in' },
              { nodeId: 'out', nodeName: '', nodeType: 'mqtt out' },
            ],
          },
          {
            flowId: 'tab2',
            nodes: [
              { nodeId: 'far', nodeName: 'Far', nodeType: 'mqtt in' },
              { nodeId: 'inner', nodeName: 'Inner', nodeType: 'mqtt in' },
            ],
          },
        ])
      );
    });

    it('takes "not connected" for a lost connection', async () => {
      const down = await collect('node.disconnected');
      const up = await collect('node.reconnected');

      status({ fill: 'red', shape: 'ring', text: 'node-red:common.status.not-connected' }, 'in');
      status({ fill: 'red', shape: 'ring', text: 'Not connected' }, 'far');
      await vi.advanceTimersByTimeAsync(10_000);

      await vi.waitFor(() => expect(down).toHaveLength(2));
      expect(up).toEqual([]);
    });

    it('says nothing when a deploy disconnects a node for a moment', async () => {
      const down = await collect('node.disconnected');
      const up = await collect('node.reconnected');

      status(DOWN, 'in');
      await vi.advanceTimersByTimeAsync(2_000);
      status(CONNECTING, 'in');
      status(UP, 'in');
      await vi.advanceTimersByTimeAsync(30_000);
      status(DOWN, 'far');
      await vi.advanceTimersByTimeAsync(10_000);

      await vi.waitFor(() => expect(down).toHaveLength(1));
      expect(down[0]).toMatchObject({ flowId: 'tab2' });
      expect(up).toEqual([]);
    });

    it('waits for Node-RED when it is down itself', async () => {
      const seen = await collect('node.disconnected');

      nodeRedAnswers = false;
      status(DOWN, 'in', 'far');
      await vi.advanceTimersByTimeAsync(20_000);
      nodeRedAnswers = true;
      status(UP, 'in');
      await vi.advanceTimersByTimeAsync(10_000);

      await vi.waitFor(() => expect(seen).toHaveLength(1));
      expect(seen[0]).toMatchObject({ flowId: 'tab2', nodes: [{ nodeId: 'far' }] });
    });

    it('reports a node that is back, and only when its loss was reported', async () => {
      const down = await collect('node.disconnected', { flowId: 'tab1' });
      const up = await collect('node.reconnected', { flowId: 'tab1' });

      status(DOWN, 'in');
      // Retries while the broker is still away change nothing.
      await vi.advanceTimersByTimeAsync(8_000);
      status(CONNECTING, 'in');
      status(DOWN, 'in');
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.waitFor(() => expect(down).toHaveLength(1));

      status(UP, 'in', 'out');
      await vi.advanceTimersByTimeAsync(10_000);
      await vi.waitFor(() =>
        expect(up).toEqual([
          {
            flowId: 'tab1',
            nodes: [{ nodeId: 'in', nodeName: 'Listen', nodeType: 'mqtt in' }],
          },
        ])
      );

      status(DOWN, 'in');
      await vi.advanceTimersByTimeAsync(10_000);
      await vi.waitFor(() => expect(down).toHaveLength(2));
    });
  });
});
