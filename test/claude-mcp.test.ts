/**
 * The Claude Code adapter running inside the real MCP server against a real
 * hub: a peer sends, and the message has to come out the other end as a
 * channel event or as a hook hint followed by read_inbox.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runClaudeHook } from '../src/adapters/claude/hooks.ts';
import { claudeAdapter } from '../src/adapters/claude/index.ts';
import { readRunState } from '../src/adapters/claude/state.ts';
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
  env = { ...fixture.env, CLAUDE_PROJECT_DIR: '/work/api' };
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
const channelEvents = () => events.filter((e) => e.method === 'notifications/claude/channel');

describe('Claude Code with the channel loaded', () => {
  beforeEach(() => connect(true));

  it('declares the channel capability and explains channel events', () => {
    expect(agent.getServerCapabilities()?.experimental).toHaveProperty('claude/channel');
    expect(agent.getInstructions()).toContain('<channel source="comms"');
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

  it('keeps the message unread, holds the turn open once, and clears after read_inbox', async () => {
    await peerSend('Can you rename the cursor field?', 'request');
    await until(() => readRunState(PID, env)?.unread.length === 1, 'the unread state');
    expect(channelEvents()).toEqual([]);
    expect(await unreadOnHub()).toEqual(['Can you rename the cursor field?']);

    const mid = JSON.parse((await hook('PostToolUse', { tool_name: 'Edit' })).stdout);
    expect(mid.hookSpecificOutput.additionalContext).toContain('1 of them waiting for an answer');
    const stop = JSON.parse((await hook('Stop')).stdout);
    expect(stop.decision).toBe('block');
    expect(JSON.stringify([mid, stop])).not.toContain('rename');

    const inbox = await agent.callTool({ name: 'read_inbox', arguments: {} });
    const text = JSON.stringify(inbox.content);
    expect(text).toContain('Can you rename the cursor field?');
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
