import { createServer } from 'node:http';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { renderPeerMessage } from '../src/adapter.ts';
import { runBridge } from '../src/adapters/codex/bridge.ts';
import { codexKey } from '../src/adapters/codex/index.ts';
import { CodexConnection } from '../src/adapters/codex/rpc.ts';
import { agentFixture } from './agent-fixture.ts';

interface Incoming {
  id?: number;
  method?: string;
  params: {
    threadId: string;
    cursor: string | null;
    turnId: string;
    input: unknown[];
    toolOutput: { name: string; output: string };
  };
}

// Use a real Unix WebSocket even on machines with no Codex installation.
// The server deliberately asks for interactive input and delays receipts.
async function setup() {
  const fixture = await agentFixture();
  const path = join(fixture.home, 'test ø.sock');
  const server = createServer();
  const sockets = new WebSocketServer({ server });
  const abort = new AbortController();
  const connection = new CodexConnection(path);
  const calls: Incoming[] = [];
  const outputs: string[] = [];
  const confirmed = new Set<string>();
  const logs: string[] = [];
  let bridge: Promise<void> | undefined;
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(path, resolve));

  sockets.on('connection', (socket) => {
    socket.on('message', (data) => {
      const call = JSON.parse(data.toString()) as Incoming;
      calls.push(call);
      const { id, params } = call;
      const reply = (result: object) => socket.send(JSON.stringify({ id, result }));
      switch (call.method) {
        case 'initialize': return reply({});
        case 'initialized': return;
        case 'thread/loaded/list':
          return reply(params.cursor ? { data: ['root'], nextCursor: null } : { data: ['child', 'worker'], nextCursor: 'next' });
        case 'thread/read':
          return reply({ thread: {
            id: params.threadId, status: { type: 'active' }, cwd: fixture.home,
            parentThreadId: params.threadId === 'child' ? 'root' : null,
            source: params.threadId === 'worker' ? { subAgent: 'review' } : 'cli',
          } });
        case 'turn/start':
          outputs.push(params.toolOutput.output);
          socket.send(JSON.stringify({ method: 'mcpServer/elicitation/request', id: 9000, params: { message: 'approve?' } }));
          return reply({ turn: { id: 'turn-' + outputs.length } });
        case 'thread/items/list': {
          const output = outputs[Number(params.turnId.split('-')[1]) - 1];
          return reply({ data: [
            { item: { type: 'functionCallOutput', name: 'other', output } },
            { item: { type: 'functionCallOutput', name: 'comms_message', output: confirmed.has(params.turnId) ? output : 'different' } },
          ] });
        }
      }
    });
  });

  return {
    ...fixture, connection, calls, confirmed, outputs, logs, abort, sockets,
    start(threadId?: string) {
      bridge = runBridge({ client: fixture.client, connection, threadId, signal: abort.signal, log: (line) => logs.push(line) });
      return bridge;
    },
    async close() {
      abort.abort();
      connection.close();
      await bridge?.catch(() => {});
      for (const socket of sockets.clients) socket.terminate();
      sockets.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fixture.close();
    },
  };
}

let f: Awaited<ReturnType<typeof setup>>;
beforeEach(async () => { f = await setup(); });
afterEach(async () => { await f.close(); });

it.skipIf(process.platform === 'win32')('batches directed backlog and confirms independent receipts without touching other threads or approvals', async () => {
  const { client, other, peer, calls, outputs, confirmed } = f;
  const session = await client.registerSession({ key: codexKey('root'), agent: 'codex' });
  await client.closeSession(session.id);
  const send = (body: string, kind: 'note' | 'request' | 'question', to = session.id) =>
    other.send({ body, kind, to, from: peer.id });
  const first = await send('first', 'question');
  const note = await send('quiet', 'note');
  const second = await send('second', 'request');
  const bridge = f.start();
  await vi.waitFor(() => expect(outputs).toHaveLength(1));
  expect(outputs[0]).toBe([first.message, second.message].map(renderPeerMessage).join('\n\n'));
  expect((await client.listSessions({ user: 'ann' })).map((s) => s.id)).toEqual([session.id]);
  const group = await send('group', 'question', '@ann');
  const everyone = await send('all', 'request', '*');
  const next = await send('next', 'request');
  await vi.waitFor(() => expect(outputs).toHaveLength(2));
  expect(outputs[1]).toBe(renderPeerMessage(next.message));
  for (const call of calls.filter((c) => c.method === 'turn/start')) {
    expect(call.params).toMatchObject({ threadId: 'root', input: [], toolOutput: { name: 'comms_message' } });
  }
  const unread = async () => (await client.inbox(session.id)).messages.map((m) => m.id);
  confirmed.add('turn-2');
  await vi.waitFor(async () => expect(await unread()).toEqual(
    [first, note, second, group, everyone].map((m) => m.message.id)), { timeout: 2000 });
  confirmed.add('turn-1');
  await vi.waitFor(async () => expect(await unread()).toEqual(
    [note, group, everyone].map((m) => m.message.id)), { timeout: 2500 });
  expect(calls.some((c) => c.id === 9000 || c.method === 'thread/resume')).toBe(false);
  expect(JSON.stringify(calls)).not.toContain(f.env.COMMS_TOKEN);
  f.abort.abort();
  await bridge;
  expect((await client.getSession(session.id)).status).toBe('offline');
});

it.skipIf(process.platform === 'win32').each(['missing', 'child', 'worker'])('refuses attach to %s without starting or resuming a thread', async (id) => {
  await expect(f.start(id)).rejects.toThrow(/not loaded|root Codex thread/);
  expect(f.calls.some((call) => ['thread/start', 'thread/resume', 'turn/start'].includes(call.method ?? ''))).toBe(false);
  expect(await f.client.listSessions({ user: 'ann' })).toEqual([]);
});

it.skipIf(process.platform === 'win32')('can recover from a dropped socket and leaves an unconfirmed delivery unread on shutdown', async () => {
  const bridge = f.start('root');
  await vi.waitFor(() => expect(f.logs.join(' ')).toContain('Live delivery'));
  const [session] = await f.client.listSessions({ user: 'ann' });
  for (const socket of f.sockets.clients) socket.terminate();
  await vi.waitFor(() => expect(f.sockets.clients.size).toBe(0));
  await f.other.send({ from: f.peer.id, to: session!.id, kind: 'question', body: 'still waiting' });
  await vi.waitFor(() => expect(f.outputs).toHaveLength(1));
  expect(f.calls.filter((call) => call.method === 'initialize')).toHaveLength(2);
  f.abort.abort();
  await bridge;
  expect((await f.client.inbox(session!.id)).messages[0]?.body).toBe('still waiting');
});
