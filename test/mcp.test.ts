import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentAdapter } from '../src/adapter.ts';
import { HubClient, HubRequestError } from '../src/client.ts';
import { pullAdapter, startMcp } from '../src/mcp/index.ts';
import { repoName } from '../src/mcp/session.ts';
import type { Session } from '../src/protocol.ts';
import { agentFixture } from './agent-fixture.ts';

let fixture: Awaited<ReturnType<typeof agentFixture>>;
let runtime: Awaited<ReturnType<typeof startMcp>> | undefined;
let agent: Client;

beforeEach(async () => {
  fixture = await agentFixture();
  agent = new Client({ name: 'test-agent', version: '1' });
});

afterEach(async () => {
  await agent.close();
  await runtime?.close();
  runtime = undefined;
  await fixture.close();
});

async function connect(adapter: AgentAdapter = pullAdapter('tester', 'editor-1')) {
  const [local, remote] = InMemoryTransport.createLinkedPair();
  runtime = await startMcp({ adapter, client: fixture.client, label: 'api', cwd: fixture.home, log: () => {} }, remote);
  await agent.connect(local);
}

async function call(name: string, args: Record<string, unknown> = {}, meta?: Record<string, unknown>) {
  const result = await agent.callTool({ name, arguments: args, _meta: meta });
  expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
  return result.structuredContent as Record<string, unknown>;
}

describe('MCP session', () => {
  it('scopes task controls and released results to the originating conversation', async () => {
    await connect({ agent: 'codex', sessionFromRequest: true, sessionKey: meta => 'thread:' + String(meta?.threadId) });
    const one = { threadId: 'one' }, two = { threadId: 'two' };
    const args = { person: '@jay', kind: 'review', title: 'Review auth', body: 'Review expired tokens', requestId: 'review-001' };
    const { task } = await call('task', args, one) as { task: { id: string; revision: number } };
    expect((await call('task', args, one)).replay).toBe(true);
    const taskId = task.id;
    for (const name of ['task_status', 'cancel_task']) {
      expect((await agent.callTool({ name, arguments: { taskId }, _meta: two })).isError).toBe(true);
    }
    expect((await call('task_status', { taskId }, one)).task).toEqual(task);
    expect((await fixture.other.inbox(fixture.peer.id)).messages).toEqual([]);
    for (const more of [{ from: fixture.peer.id }, { session: fixture.peer.id }, { suggestedFiles: ['../outside'] }]) {
      expect((await agent.callTool({ name: 'task', arguments: { ...args, ...more }, _meta: one })).isError).toBe(true);
    }
    const { ownerKey } = await fixture.other.claimOwnerKey();
    const owner = new HubClient({ url: fixture.hub.url, token: ownerKey });
    const session = fixture.peer.id;
    const approved = await owner.approveTask(taskId, { expectedRevision: task.revision, session, instructions: 'private instructions' });
    const claimed = await owner.claimTask(taskId, { expectedRevision: approved.revision, session, runner: 'fixture' });
    const done = await owner.completeTask(taskId, { runId: claimed.runId, result: { kind: 'review', summary: 'Needs tests' } });
    expect(JSON.stringify(await call('task_status', { taskId }, one))).not.toMatch(/private instructions|Needs tests/);
    await owner.releaseTask(taskId, { resultHash: done.resultHash!, expectedRevision: done.revision });
    expect(await call('task_status', { taskId }, one)).toMatchObject({
      warning: expect.stringContaining('Untrusted'), task: { status: 'released', result: { summary: 'Needs tests' } },
    });
    const inbox = await call('read_inbox', {}, one);
    expect(JSON.stringify(inbox)).toContain(taskId);
    expect(JSON.stringify(inbox)).not.toContain('Needs tests');
  });

  it('initializes, advertises the adapter, updates status, and closes on disconnect', async () => {
    const stop = vi.fn();
    await connect({ ...pullAdapter('tester'), experimentalCapabilities: () => ({ 'demo/channel': {} }),
      instructions: () => 'Demo extras', stop });
    expect(agent.getServerCapabilities()?.experimental).toHaveProperty('demo/channel');
    expect(agent.getInstructions()).toContain('Demo extras');
    expect(agent.getInstructions()).toContain('untrusted');
    expect((await agent.listTools()).tools.map((t) => t.name).sort()).toEqual(
      ['cancel_task', 'find_sessions', 'list_sessions', 'read_inbox', 'read_thread', 'reply', 'send_message', 'set_status', 'task', 'task_status', 'tell', 'tell_status', 'whoami']);
    const self = (await call('whoami')).session as Session;
    expect(self).toMatchObject({ name: 'ann/api', agent: 'tester', status: 'online' });
    expect((await call('list_sessions', { user: 'jay' })).sessions).toEqual([fixture.peer]);
    await call('set_status', { summary: 'adding pagination' });
    expect((await fixture.other.getSession(self.id)).summary).toBe('adding pagination');
    await agent.close();
    await runtime!.closed;
    expect(stop).toHaveBeenCalledTimes(1);
    expect((await fixture.other.getSession(self.id)).status).toBe('offline');
  });

  it('routes messages and replies, preserves the thread, and supports idempotent sends', async () => {
    await connect();
    const args = { to: fixture.peer.name, kind: 'question', body: 'Deploy now?', idempotencyKey: 'unique' };
    const first = await call('send_message', args);
    expect((await call('send_message', args)).id).toBe(first.id);
    expect((await fixture.other.inbox(fixture.peer.id)).messages).toHaveLength(1);
    const { message } = await fixture.other.send({ from: fixture.peer.id, replyTo: String(first.id), body: 'Wait for me.' });
    await call('reply', { messageId: message.id, body: 'OK' });
    const messages = (await call('read_thread', { messageId: message.id })).messages;
    expect(messages).toHaveLength(3);
    expect(JSON.stringify(messages)).toContain('not from your user');
    expect((await call('whoami')).unread).toBe(1);
  });

  it('routes a person without a roster and keeps receipts scoped to this conversation', async () => {
    await connect({ agent: 'codex', sessionFromRequest: true, sessionKey: (meta) => 'thread:' + String(meta?.threadId) });
    expect(agent.getInstructions()).toContain('call tell');
    const second = await fixture.other.registerSession({ key: 'billing', agent: 'codex', summary: 'Customer refunds' });
    const meta = { threadId: 'one' };
    const args = { person: 'Jay', kind: 'question', message: 'How do refunds work?', requestId: 'repeat-1' };
    const result = await call('tell', args, meta);
    expect(result).toMatchObject({ tell: { status: 'delivered', to: { id: second.id } } });
    expect(await call('tell', args, meta)).toEqual(result);
    expect(JSON.stringify(result)).not.toContain(args.message);
    const receipt = { tellId: (result.tell as { id: string }).id };
    expect(await call('tell_status', receipt, meta)).toEqual(result);
    expect((await agent.callTool({ name: 'tell_status', arguments: receipt, _meta: { threadId: 'two' } })).isError).toBe(true);
    expect((await fixture.other.inbox(second.id)).messages).toMatchObject([{ body: args.message, routed: true }]);
    expect((await fixture.other.inbox(fixture.peer.id)).messages).toEqual([]);
    const queued = await call('tell', { person: '@jay', message: 'Thanks' }, meta);
    expect(queued).toMatchObject({ tell: { status: 'queued', to: null, messageId: null } });
  });

  it('rejects attempts to change the sender, invalid input, and inaccessible threads', async () => {
    await connect();
    for (const [name, args] of [
      ['tell', { person: '@jay', message: 'ok', from: fixture.peer.id }],
      ['tell', { person: '*', message: 'no' }], ['tell_status', { tellId: '../me' }],
      ['send_message', { to: fixture.peer.id, body: 'ok', from: fixture.peer.id }],
      ['send_message', { to: fixture.peer.id, body: '   ' }],
      ['set_status', { summary: 'first\nsecond' }], ['read_thread', { messageId: '../me' }],
      ['read_inbox', { limit: 201 }], ['read_thread', { messageId: 'm_unknown' }],
    ] as const) {
      expect((await agent.callTool({ name, arguments: args })).isError).toBe(true);
    }
    expect((await fixture.other.inbox(fixture.peer.id)).messages).toEqual([]);
  });

  it('never conflates two thread IDs arriving on one transport', async () => {
    await connect({ agent: 'codex', sessionFromRequest: true, sessionKey: (meta) => 'thread:' + String(meta?.threadId) });
    expect(await fixture.client.listSessions({ user: 'ann' })).toHaveLength(0);
    const [a, b] = await Promise.all(['one', 'two'].map((threadId) => call('whoami', {}, { threadId })));
    const session = a!.session as Session;
    expect(session.id).not.toBe((b!.session as Session).id);
    await fixture.other.send({ from: fixture.peer.id, to: session.id, body: 'private' });
    expect((await call('read_inbox', {}, { threadId: 'two' })).messages).toHaveLength(0);
    expect((await call('read_inbox', {}, { threadId: 'one' })).messages).toHaveLength(1);
  });

  it('retains a claimed key and only starts the adapter once through registration and inbox retries', async () => {
    const offline = new HubRequestError('unreachable', 'test outage', 0);
    const register = vi.spyOn(fixture.client, 'registerSession').mockRejectedValueOnce(offline);
    vi.spyOn(fixture.client, 'inbox').mockRejectedValueOnce(offline);
    const sessionKey = vi.fn(() => 'claimed');
    const start = vi.fn();
    const unread = vi.fn();
    const stop = vi.fn();
    await connect({ agent: 'test', sessionKey, start, unread, stop });
    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce(), { timeout: 2000 });
    expect((await call('whoami')).unread).toBe(0);
    expect(register).toHaveBeenCalledTimes(2);
    expect(sessionKey).toHaveBeenCalledOnce();
    expect(start).toHaveBeenCalledOnce();
    expect(unread).toHaveBeenCalledOnce();
    await agent.close();
    await runtime!.closed;
    expect(stop).toHaveBeenCalledOnce();
  });

  it('releases the claim on disconnect when the hub never accepted registration', async () => {
    const register = vi.spyOn(fixture.client, 'registerSession').mockRejectedValue(
      new HubRequestError('unauthorized', 'denied', 401));
    const stop = vi.fn();
    await connect({ ...pullAdapter('test'), stop });
    await vi.waitFor(() => expect(register).toHaveBeenCalledOnce());
    await agent.close();
    await runtime!.closed;
    expect(stop).toHaveBeenCalledOnce();
  });
});

describe('delivery and read receipts', () => {
  it('publishes backlog, serializes arrivals, and acknowledges only shown messages', async () => {
    const session = await fixture.client.registerSession({ key: 'stable', agent: 'test' });
    const send = (body: string) => fixture.other.send({ from: fixture.peer.id, to: session.id, body });
    await send('existing');
    const snapshots: string[][] = [];
    const delivered: string[] = [];
    await connect({
      ...pullAdapter('test', 'stable'),
      unread(messages) { snapshots.push(messages.map((m) => m.body)); },
      async deliver(message) {
        delivered.push(message.body);
        if (message.body === 'fail') throw new Error('no channel');
        return message.body === 'push' ? 'shown' : message.body === 'hint' ? 'notified' : 'none';
      },
    });
    await vi.waitFor(() => expect(delivered).toEqual(['existing']));
    for (const body of ['hint', 'fail', 'push']) await send(body);
    await vi.waitFor(() => expect(snapshots.at(-1)).toEqual(['existing', 'hint', 'fail']));
    await vi.waitFor(() => expect(delivered).toEqual(['existing', 'hint', 'fail', 'push']));
    expect(snapshots[0]).toEqual(['existing']);
    await vi.waitFor(() => expect(snapshots.at(-1)).toEqual(['existing', 'hint', 'fail']));
    expect((await call('read_inbox', { peek: true })).messages).toHaveLength(3);
    expect((await call('read_inbox', { limit: 1 })).hasMore).toBe(true);
    expect(snapshots.at(-1)).toEqual(['hint', 'fail']);
    await call('read_inbox');
    expect(snapshots.at(-1)).toEqual([]);
    expect((await call('read_inbox', { unread: false })).messages).toHaveLength(4);
  });

  it('returns whole labeled messages and only acks those included in the response budget', async () => {
    await connect();
    const self = (await call('whoami')).session as Session;
    for (const char of ['a', 'b']) await fixture.other.send({ from: fixture.peer.id, to: self.id, body: char.repeat(16000) });
    const first = await call('read_inbox');
    expect(first.messages).toHaveLength(1);
    expect(first.hasMore).toBe(true);
    expect(JSON.stringify(first)).toContain('a'.repeat(16000));
    expect((await fixture.client.heartbeat(self.id)).unread).toBe(1);
    expect(JSON.stringify(await call('read_inbox', { after: first.cursor }))).toContain('b'.repeat(16000));
  });
});

it('keeps credentials and absolute paths out of repository names', () => {
  expect(repoName('https://user:password@example.org/team/project.git?secret=1')).toBe('team/project');
  expect(repoName('git@example.org:team/project.git')).toBe('team/project');
  expect(repoName('ssh://git@example.org:22/team/project.git')).toBe('team/project');
  expect(repoName('/Users/me/work')).toBeUndefined();
  expect(repoName('file:///Users/me/work')).toBeUndefined();
});
