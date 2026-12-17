import { createServer } from 'node:http';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { renderPeerMessage, type AdapterContext } from '../src/adapter.ts';
import { runBridge } from '../src/adapters/codex/bridge.ts';
import { codexForkRunner, DISABLED_CODEX_FEATURES } from '../src/adapters/codex/fork.ts';
import { codexAdapter, codexKey } from '../src/adapters/codex/index.ts';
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
  const fork = { network: false, provider: 'offline', mcp: 'disabled', mode: 'answer', enabled: '', omitted: '' };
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
          return reply(params.cursor ? { data: ['root'], nextCursor: null } : { data: ['child', 'worker', 'copy', 'source-only', 'origin-only'], nextCursor: 'next' });
        case 'thread/read':
          return reply({ thread: {
            id: params.threadId, status: { type: 'active' }, cwd: fixture.home,
            model: 'parent-model', modelProvider: 'offline',
            ...(params.threadId === 'copy' && { ephemeral: true, forkedFromId: 'root' }),
            ...(params.threadId === 'source-only' && { ephemeral: true, forkedFromId: null, threadSource: 'comms' }),
            ...(params.threadId === 'origin-only' && { ephemeral: true, forkedFromId: null, originator: 'comms' }),
            parentThreadId: params.threadId === 'child' ? 'root' : null,
            source: params.threadId === 'worker' ? { subAgent: 'review' } : 'cli',
          } });
        case 'config/read': return reply({ config: { mcp_servers: { comms: {}, other: {} } } });
        case 'thread/fork': return reply({
          thread: { id: 'copy', ephemeral: true, forkedFromId: 'root', status: { type: 'idle' } },
          model: 'parent-model', modelProvider: fork.provider,
          sandbox: { type: 'readOnly', networkAccess: fork.network }, approvalPolicy: 'never',
        });
        case 'experimentalFeature/list': {
          const flags = [...DISABLED_CODEX_FEATURES, 'skip_host_skill_discovery'].filter(name => name !== fork.omitted)
            .map(name => ({ name, enabled: name === 'unified_exec' || name === 'skip_host_skill_discovery' || name === fork.enabled }));
          return reply(params.cursor
            ? { data: flags.slice(5), nextCursor: null }
            : { data: flags.slice(0, 5), nextCursor: 'next' });
        }
        case 'mcpServerStatus/list':
          if (fork.mode === 'early-input') {
            socket.send(JSON.stringify({ method: 'item/tool/requestUserInput', id: 9001, params: { threadId: 'copy' } }));
          }
          return reply({ data: [{ runtimeStatus: fork.mcp }], nextCursor: null });
        case 'turn/interrupt':
        case 'thread/unsubscribe': return reply({});
        case 'turn/start':
          if (params.threadId === 'copy') {
            const completed = (threadId: string, text: string) => socket.send(JSON.stringify({
              method: 'turn/completed', params: { threadId, turn: { id: 'turn-copy', status: 'completed', items: [
                { type: 'agentMessage', text, phase: 'final_answer' }, { type: 'agentMessage', text: 'draft', phase: 'commentary' },
              ] } },
            }));
            completed('root', 'unrelated user data');
            if (fork.mode === 'answer') completed('copy', 'answer');
            if (fork.mode === 'tool') {
              for (const [id, threadId] of [[9010, 'root'], [9011, 'copy']]) {
                socket.send(JSON.stringify({ method: 'item/tool/call', id, params: { threadId } }));
              }
            }
            return reply({ turn: { id: 'turn-copy' } });
          }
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
    ...fixture, connection, calls, confirmed, outputs, logs, abort, sockets, fork, path,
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
beforeEach(async () => {
  f = await setup();
  vi.stubEnv('COMMS_HOME', f.env.COMMS_HOME);
  vi.stubEnv('COMMS_CONFIG', undefined);
  vi.stubEnv('COMMS_AUTO_ANSWER', undefined);
});
afterEach(async () => { vi.unstubAllEnvs(); await f.close(); });

it.skipIf(process.platform === 'win32')('batches directed backlog and confirms independent receipts without touching other threads or approvals', async () => {
  const { client, other, peer, calls, outputs, confirmed } = f;
  const session = await client.registerSession({ key: codexKey('root'), agent: 'codex' });
  await client.closeSession(session.id);
  const send = (body: string, kind: 'note' | 'question', to = session.id) =>
    other.send({ body, kind, to, from: peer.id });
  const first = await send('first', 'question');
  const note = await send('quiet', 'note');
  const second = await send('second', 'question');
  const bridge = f.start();
  await vi.waitFor(() => expect(outputs).toHaveLength(1));
  expect(outputs[0]).toBe([first.message, second.message].map(renderPeerMessage).join('\n\n'));
  expect((await client.listSessions({ user: 'ann' })).map((s) => s.id)).toEqual([session.id]);
  const group = await send('group', 'question', '@ann');
  const everyone = await send('all', 'question', '*');
  const next = await send('next', 'question');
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

function runCopy(signal = f.abort.signal) {
  return codexForkRunner(f.connection, 'root').answer({ prompt: 'private question', cwd: f.home, signal });
}

it('uses an isolated copy, ignores unrelated events and takes only its final answer', async () => {
  await expect(runCopy()).resolves.toEqual({ text: 'answer' });
  const params = (type: string) => f.calls.find((c) => c.method === type)?.params;
  expect(params('thread/fork')).toMatchObject({
    threadId: 'root', ephemeral: true, approvalPolicy: 'never', sandbox: 'read-only',
    model: 'parent-model', modelProvider: 'offline', runtimeWorkspaceRoots: [],
    config: {
      ...Object.fromEntries(DISABLED_CODEX_FEATURES.map(name => ['features.' + name, false])),
      'features.skip_host_skill_discovery': true, project_doc_max_bytes: 0, web_search: 'disabled',
      'mcp_servers.comms.enabled': false, 'mcp_servers.other.enabled': false,
    },
  });
  expect(f.calls.filter(c => c.method === 'experimentalFeature/list').map(c => c.params)).toEqual([
    { threadId: 'copy', cursor: null }, { threadId: 'copy', cursor: 'next' },
  ]);
  expect(params('turn/start')).toMatchObject({ threadId: 'copy', environments: [],
    collaborationMode: { mode: 'default', settings: { model: 'parent-model' } },
    approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly', networkAccess: false } });
  expect(params('thread/unsubscribe')).toEqual({ threadId: 'copy' });
  expect(params('turn/interrupt')).toBeUndefined();
});

it.each([
  { network: true }, { provider: 'different' }, { mcp: 'running' }, { enabled: 'shell_tool' },
  { enabled: 'browser_use' }, { enabled: 'workspace_dependencies' }, { omitted: 'shell_tool' }, { mode: 'early-input' },
])('fails closed before sending the question if isolation changes (%j)', async (overrides) => {
  Object.assign(f.fork, overrides);
  await expect(runCopy()).rejects.toThrow();
  expect(f.calls.some((c) => c.method === 'turn/start')).toBe(false);
  expect(f.calls.find((c) => c.method === 'thread/unsubscribe')?.params.threadId).toBe('copy');
});

it('denies a dynamic tool request on the copy without handling parent requests', async () => {
  f.fork.mode = 'tool';
  await expect(runCopy()).rejects.toThrow('tool');
  expect(f.calls.find((c) => c.id === 9011)).toMatchObject({ error: { code: -32601 } });
  expect(f.calls.find((c) => c.id === 9010)).toBeUndefined();
  expect(f.calls.find((c) => c.method === 'turn/interrupt')?.params).toEqual({ threadId: 'copy', turnId: 'turn-copy' });
});

it('interrupts only the copied turn on cancellation and releases the subscription', async () => {
  f.fork.mode = 'hang';
  const pending = runCopy();
  await vi.waitFor(() => expect(f.calls.some((c) => c.method === 'turn/start')).toBe(true));
  f.abort.abort();
  await expect(pending).rejects.toThrow();
  expect(f.calls.find((c) => c.method === 'turn/interrupt')?.params).toEqual({ threadId: 'copy', turnId: 'turn-copy' });
  expect(f.calls.find((c) => c.method === 'thread/unsubscribe')?.params.threadId).toBe('copy');
});

it('never batches an automatic question into the parent, even with replies on either side', async () => {
  const { client, other, peer, outputs } = f;
  const session = await client.registerSession({ key: codexKey('root'), agent: 'codex' });
  await client.setPolicy({ receiveFrom: '*', receiveRequestsFrom: '*', autoAnswer: { enabled: true, from: ['jay'] } });
  const { message } = await client.send({ from: session.id, to: peer.id, body: 'Any updates?' });
  await other.ack(peer.id, { ids: [message.id] });
  const reply = (body: string) => other.send({ from: peer.id, replyTo: message.id, body });
  await reply('first reply');
  const q = await other.send({ from: peer.id, to: session.id, kind: 'question', body: 'private question' });
  await reply('last reply');
  const bridge = f.start();
  await vi.waitFor(async () => expect((await other.inbox(peer.id)).messages[0]?.replyTo).toBe(q.message.id), { timeout: 3000 });
  expect(outputs).toHaveLength(1);
  expect(outputs[0]).toContain('first reply');
  expect(outputs[0]).toContain('last reply');
  expect(outputs[0]).not.toContain('private question');
  expect((await client.listSessions({ user: 'ann' }))).toHaveLength(1);
  f.abort.abort();
  await bridge;
});

async function eligible() {
  const { client, other, peer } = f;
  const session = await client.registerSession({ key: codexKey('root'), agent: 'codex' });
  await client.setPolicy({ receiveFrom: '*', receiveRequestsFrom: '*', autoAnswer: { enabled: true, from: ['jay'] } });
  await other.send({ from: peer.id, to: session.id, body: 'can you answer?', kind: 'question' });
  const [message] = (await client.inbox(session.id)).messages;
  expect(message!.autoAnswer).toBe(true);
  const context: AdapterContext = { client, session, log: (line) => f.logs.push(line), mcp: {} as AdapterContext['mcp'] };
  return { message: message!, context, adapter: codexAdapter({ threadId: 'root', socket: f.path }) };
}

it('keeps ordinary live delivery for a locally opted-out question on a bound MCP server', async () => {
  const { context, message, adapter } = await eligible();
  vi.stubEnv('COMMS_AUTO_ANSWER', '0');
  f.confirmed.add('turn-1');
  try {
    expect(await adapter.deliver!(message, context)).toBe('shown');
    expect(f.outputs).toEqual([renderPeerMessage(message)]);
    expect(f.calls.some((call) => call.method === 'thread/fork')).toBe(false);
  } finally {
    await adapter.stop!();
  }
});

it('keeps ordinary live delivery with a local opt-out in the bridge batch path', async () => {
  const { message } = await eligible();
  vi.stubEnv('COMMS_AUTO_ANSWER', 'off');
  const bridge = f.start();
  await vi.waitFor(() => expect(f.outputs).toEqual([renderPeerMessage(message)]));
  expect(f.calls.some((call) => call.method === 'thread/fork')).toBe(false);
  f.abort.abort();
  await bridge;
});

it('leaves a failed question unread without repeating the run after a replay', async () => {
  const { context, message, adapter } = await eligible();
  f.fork.network = true;
  try {
    expect(await adapter.deliver!(message, context)).toBe('none');
    await vi.waitFor(() => expect(f.logs.join(' ')).toContain('isolation'));
    expect(await adapter.deliver!(message, context)).toBe('none');
    expect(f.calls.filter((call) => call.method === 'thread/fork')).toHaveLength(1);
    expect(f.outputs).toEqual([]);
    expect((await f.client.inbox(context.session.id)).messages[0]?.id).toBe(message.id);
  } finally {
    await adapter.stop!();
  }
});
