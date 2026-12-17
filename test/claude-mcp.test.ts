/**
 * The Claude Code adapter running inside the real MCP server against a real
 * hub: a peer sends, and the message has to come out the other end as a
 * channel event or as a hook hint followed by read_inbox.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runClaudeHook } from '../src/adapters/claude/hooks.ts';
import { claudeAdapter } from '../src/adapters/claude/index.ts';
import { readRunState } from '../src/adapters/claude/state.ts';
import { HubClient } from '../src/client.ts';
import { startMcp } from '../src/mcp/index.ts';
import type { Session } from '../src/protocol.ts';
import { agentFixture } from './agent-fixture.ts';

const PID = process.pid;

let fixture: Awaited<ReturnType<typeof agentFixture>>;
let runtime: Awaited<ReturnType<typeof startMcp>> | undefined;
let agent: Client;
let events: { method: string; params: any }[];
let env: Record<string, string | undefined>;
let self: Session;

beforeEach(async () => {
  fixture = await agentFixture();
  env = { ...fixture.env, CLAUDE_PROJECT_DIR: '/work/api', CLAUDE_CODE_SESSION_ID: 'conversation-one' };
  agent = new Client({ name: 'claude-code', version: 'test' });
  events = [];
  agent.fallbackNotificationHandler = async (n) => void events.push(n as { method: string; params: any });
});

afterEach(async () => {
  await agent.close();
  await runtime?.close();
  runtime = undefined;
  await fixture.close();
});

async function connect(channel: boolean) {
  const [local, remote] = InMemoryTransport.createLinkedPair();
  runtime = await startMcp(
    { adapter: claudeAdapter({ env, pid: PID, channel }), client: fixture.client, label: 'api', cwd: fixture.home, log: () => {} },
    remote,
  );
  await agent.connect(local);
  self = ((await agent.callTool({ name: 'whoami', arguments: {} })).structuredContent as { session: Session }).session;
}

async function until(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 4000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const peerSend = (body: string, kind: 'note' | 'question' | 'request' = 'question', to = 'ann/api') =>
  fixture.other.send({ from: fixture.peer.id, to, body, kind });
const unreadOnHub = async () => (await fixture.client.inbox(self.id)).messages.map((m) => m.body);
const hook = (event: string, input: object = {}) => runClaudeHook(event, JSON.stringify(input), { env, pid: PID });

it('removes expired and declined decisions from reminders while another note remains unread', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  try {
    await connect(false);
    const { client, other, hub, peer } = fixture;
    const owner = new HubClient({ url: hub.url, token: (await client.claimOwnerKey()).ownerKey });
    const decision = (decisionTtlSeconds: number) => other.send({ from: peer.id, to: self.id, kind: 'decision',
      body: 'Should this change go out now?', decisionTtlSeconds });
    const note = await peerSend('Keep this note', 'note');
    const { message } = await decision(3600);
    await decision(60);
    const ids = () => readRunState(PID, env)?.unread.map(entry => entry.id);
    await vi.waitFor(() => expect(ids()).toHaveLength(3));
    await owner.declineDecision(message.id);
    vi.setSystemTime(Date.now() + 61_000);
    vi.advanceTimersByTime(15_000);
    await vi.waitFor(() => expect(ids()).toEqual([note.message.id]));
    expect((await hook('UserPromptSubmit')).stdout).toContain('1 unread message');
    expect(await unreadOnHub()).toEqual(['Keep this note']);
  } finally { vi.useRealTimers(); }
});
const channelEvents = () => events.filter((e) => e.method === 'notifications/claude/channel');

describe('conversation changes on one Claude Code connection', () => {
  const change = (id: string, source: string) => hook('SessionStart', { session_id: id, source });
  const who = async () => (await agent.callTool({ name: 'whoami' })).structuredContent as { session: Session; unread: number };

  it('switches immediately on /clear and recovers the right unread mail on resume', async () => {
    await connect(false);
    await peerSend('only for the first conversation');
    await until(() => readRunState(PID, env)?.unread.length === 1, 'first unread');
    expect((await hook('UserPromptSubmit', { session_id: 'conversation-one' })).stdout).toContain('1 unread');
    await change('conversation-two', 'clear');
    expect((await hook('UserPromptSubmit', { session_id: 'conversation-two' })).stdout).toBe('');
    const [second, same] = await Promise.all([who(), who()]);
    expect(second.session.id).not.toBe(self.id);
    expect(same.session.id).toBe(second.session.id);
    expect(second.unread).toBe(0);
    expect((await fixture.other.getSession(self.id)).status).toBe('offline');
    expect((await agent.callTool({ name: 'read_inbox' })).structuredContent).toMatchObject({ messages: [] });
    await peerSend('for the second conversation', 'question', second.session.id);
    await until(() => readRunState(PID, env)?.unread.length === 1, 'second unread');
    await change('conversation-one', 'resume');
    expect(await who()).toMatchObject({ session: { id: self.id }, unread: 1 });
    expect((await hook('UserPromptSubmit', { session_id: 'conversation-one' })).stdout).toContain('1 unread');
    expect(await unreadOnHub()).toEqual(['only for the first conversation']);
    expect((await fixture.other.getSession(second.session.id)).status).toBe('offline');
    expect(await fixture.client.listSessions({ user: 'ann' })).toHaveLength(2);
  });

  it('moves the live channel while idle, without pushing or acknowledging the old conversation', async () => {
    await connect(true);
    await change('idle-two', 'clear');
    await peerSend('wrong conversation', 'question', self.id);
    await until(() => {
      const session = readRunState(PID, env)?.sessionId;
      return !!session && session !== self.id;
    }, 'channel rebind');
    await peerSend('correct conversation', 'question', readRunState(PID, env)!.sessionId!);
    await until(() => channelEvents().length > 0, 'new channel delivery');
    expect(channelEvents().map((e) => e.params.content)).toEqual([expect.stringContaining('correct conversation')]);
    expect(await unreadOnHub()).toEqual(['wrong conversation']);
  });

  it('does not send as a different conversation if the host switches during registration', async () => {
    await connect(false);
    const register = fixture.client.registerSession.bind(fixture.client);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const spy = vi.spyOn(fixture.client, 'registerSession').mockImplementationOnce(async (request) => {
      started.resolve();
      await release.promise;
      return register(request);
    });
    try {
      await change('two', 'clear');
      const send = agent.callTool({ name: 'send_message', arguments: { to: fixture.peer.id, body: 'from two' } });
      await started.promise;
      await change('three', 'clear');
      const active = who();
      release.resolve();
      expect((await send).isError).toBe(true);
      expect((await active).session.id).not.toBe(self.id);
      expect((await fixture.other.inbox(fixture.peer.id)).messages).toEqual([]);
    } finally {
      release.resolve();
      spy.mockRestore();
    }
  });
});

describe('Claude Code with the channel loaded', () => {
  beforeEach(() => connect(true));

  it('declares the channel capability and explains channel events', () => {
    expect(agent.getServerCapabilities()?.experimental).toHaveProperty('claude/channel');
    expect(agent.getInstructions()).toContain('<channel source="comms"');
  });

  it('rejects legacy cross-user requests without waking the channel or leaving unread instructions', async () => {
    await expect(peerSend('Rename the field', 'request')).rejects.toMatchObject({ code: 'use_task' });
    const proposed = await fixture.other.createTask({
      from: fixture.peer.id, session: self.id, kind: 'patch', title: 'Rename', body: 'Rename the field', requestId: 'rename_field',
    });
    expect(proposed.task.status).toBe('proposed');
    // Wait for a subsequent event on the same stream before checking for unwanted pushes.
    await peerSend('Version two is ready', 'note');
    await until(() => readRunState(PID, env)?.unread.length === 1, 'the passive note');
    expect(channelEvents()).toEqual([]);
    expect(await unreadOnHub()).toEqual(['Version two is ready']);
    expect((await hook('PostToolUse', { tool_name: 'Edit' })).stdout).toBe('');
  });

  it('pushes a question into the session, marks it read, and the reply tool answers it', async () => {
    const sent = await peerSend('What does GET /orders return?');
    await until(() => channelEvents().length === 1, 'the channel event');
    const event = channelEvents()[0]!;
    expect(event.params.meta).toMatchObject({ messageId: sent.message.id, from: 'jay/web', kind: 'question' });
    expect(event.params.content).toContain('What does GET /orders return?');
    expect(event.params.content).toContain('not from your user');
    await until(async () => (await unreadOnHub()).length === 0, 'the ack');

    const reply = await agent.callTool({ name: 'reply', arguments: { messageId: sent.message.id, body: 'items + nextCursor' } });
    expect(reply.isError, JSON.stringify(reply.content)).not.toBe(true);
    const back = (await fixture.other.inbox(fixture.peer.id)).messages;
    expect(back.map((m) => [m.kind, m.body, m.replyTo])).toEqual([['reply', 'items + nextCursor', sent.message.id]]);
    // Nothing left for the hooks to bring up.
    expect((await hook('Stop')).stdout).toBe('');
  });

  it('leaves notes and broadcasts for the next turn, where a hook points at them', async () => {
    await peerSend('FYI: deploy freeze at 5', 'note');
    await peerSend('anyone seen the flaky test?', 'question', '*');
    await until(() => readRunState(PID, env)?.unread.length === 2, 'the unread state');
    expect(channelEvents()).toEqual([]);
    expect((await hook('Stop')).stdout).toBe('');
    const hint = JSON.parse((await hook('UserPromptSubmit')).stdout);
    expect(hint.hookSpecificOutput.additionalContext).toContain('2 unread messages');

    const inbox = await agent.callTool({ name: 'read_inbox', arguments: {} });
    expect(JSON.stringify(inbox.content)).toContain('deploy freeze at 5');
    await until(() => readRunState(PID, env)?.unread.length === 0, 'the unread state to clear');
    expect(await unreadOnHub()).toEqual([]);
  });
});

describe('Claude Code without the channel', () => {
  beforeEach(() => connect(false));

  it('leaves the turn alone and clears the message only after read_inbox', async () => {
    const question = 'Was the cursor field renamed?';
    await peerSend(question);
    await until(() => readRunState(PID, env)?.unread.length === 1, 'the unread state');
    expect(channelEvents()).toEqual([]);
    expect(await unreadOnHub()).toEqual([question]);

    const mid = JSON.parse((await hook('PostToolUse', { tool_name: 'Edit' })).stdout);
    expect(mid.hookSpecificOutput.additionalContext).toContain('1 of them waiting for an answer');
    expect(await hook('Stop')).toEqual({ stdout: '', exitCode: 0 });
    expect(JSON.stringify(mid)).not.toContain('rename');
    expect(await unreadOnHub()).toEqual([question]);

    const inbox = await agent.callTool({ name: 'read_inbox', arguments: {} });
    const text = JSON.stringify(inbox.content);
    expect(text).toContain(question);
    expect(text).toContain('not from your user');
    await until(() => readRunState(PID, env)?.unread.length === 0, 'the unread state to clear');
    expect((await hook('Stop')).stdout).toBe('');
    expect((await hook('PostToolUse', { tool_name: 'Edit' })).stdout).toBe('');
  });

  it('removes its state and goes offline when Claude Code disconnects', async () => {
    expect(readRunState(PID, env)).toMatchObject({ sessionId: self.id, sessionName: 'ann/api', channel: false });
    await agent.close();
    await runtime!.closed;
    expect(readRunState(PID, env)).toBeNull();
    expect((await fixture.other.getSession(self.id)).status).toBe('offline');
  });
});
