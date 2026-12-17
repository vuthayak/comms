import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { renderPeerMessage, shouldWakeSession, type AdapterContext } from '../src/adapter.ts';
import { runClaudeHook } from '../src/adapters/claude/hooks.ts';
import { claudeAdapter } from '../src/adapters/claude/index.ts';
import { readRunState } from '../src/adapters/claude/state.ts';
import { INBOX_HINT, runCodexHook } from '../src/adapters/codex/hooks.ts';
import { codexKey } from '../src/adapters/codex/index.ts';
import { reviewHint, reviewSignal } from '../src/attention.ts';
import { HubClient } from '../src/client.ts';
import { autoAnswer, wantsAutoAnswer } from '../src/fork.ts';
import { DEFAULT_POLICY } from '../src/protocol.ts';
import { agentFixture } from './agent-fixture.ts';

let app: Awaited<ReturnType<typeof agentFixture>>;
const choice = 'Switch pagination before launch?';

beforeEach(async () => {
  app = await agentFixture();
  await app.client.setPolicy({ ...DEFAULT_POLICY, autoAnswer: { enabled: true, from: ['jay'], routed: true } });
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await app.close();
});

it('keeps a direct decision and human response quiet even without passive flags or with stray copy flags', async () => {
  const { client, peer, other, env } = app;
  const session = await client.registerSession({ agent: 'codex', key: 'direct' });
  const { message } = await other.send({ from: peer.id, to: session.id, kind: 'decision', body: choice });
  const owner = new HubClient({ url: env.COMMS_URL, token: (await client.claimOwnerKey()).ownerKey });
  const { message: reply } = await owner.answerDecision(message.id, 'Keep offset until launch.');
  expect(reply).toMatchObject({ decisionAnswer: true, replyTo: message.id });
  expect(renderPeerMessage(message)).toContain('Only the recipient\'s human can answer');
  expect(renderPeerMessage(reply)).toContain('Decision from @ann');
  expect(renderPeerMessage(reply)).toContain('never authorizes work');
  const second = await other.send({ from: peer.id, to: session.id, kind: 'decision', body: choice });
  const { message: decline } = await owner.declineDecision(second.message.id);
  expect(renderPeerMessage(decline)).toContain('declined to decide');
  expect(renderPeerMessage(decline)).not.toContain('This answers');
  for (const decisionStatus of ['expired', 'answered', 'declined'] as const) {
    const history = renderPeerMessage({ ...message, decisionStatus });
    expect(history).toContain(decisionStatus);
    expect(history).not.toContain('comms decide');
  }
  const check = vi.spyOn(client, 'autoAnswerCheck');
  const answer = vi.fn(async () => ({ text: 'must not run' }));
  for (const item of [message, reply, decline]) {
    const direct = { ...item, readAt: null, routed: false, passive: false, to: 'ann/api' };
    expect(shouldWakeSession(direct)).toBe(false);
    expect(wantsAutoAnswer({ ...direct, autoAnswer: true }, env)).toBe(false);
    const flagged = { ...direct, autoAnswer: true, background: true, routed: true };
    expect(await autoAnswer(flagged, { client, session, log: vi.fn() }, { agent: 'codex', answer }, { env })).toBe('skipped');
  }
  expect(check).not.toHaveBeenCalled();
  expect(answer).not.toHaveBeenCalled();
});

it('Codex waits for a prompt, distinguishes read from answered and mentions an outstanding choice once', async () => {
  const { client, peer, other, env, home } = app;
  const thread = 'decision-test';
  const session = await client.registerSession({ key: codexKey(thread), agent: 'codex' });
  let time = 0;
  const hook = async (event = 'UserPromptSubmit') => {
    time += 4000;
    const input = JSON.stringify({ session_id: thread, hook_event_name: event, cwd: home });
    const { stdout } = await runCodexHook(event, input, { env, now: () => time });
    return stdout ? JSON.parse(stdout).hookSpecificOutput.additionalContext as string : '';
  };
  expect(await hook('SessionStart')).toBe('');
  const { message } = await other.send({ from: peer.id, to: session.id, kind: 'decision', body: choice });
  expect(await hook('PostToolUse')).toBe('');
  expect(await hook()).toBe(INBOX_HINT);
  expect(await hook()).toBe('');
  await client.ack(session.id, { ids: [message.id] });
  expect(await hook('PostToolUse')).toBe('');
  const hint = await hook();
  expect(hint).toContain('comms decide');
  expect(hint).not.toContain(choice);
  expect(hint).not.toContain('jay');
  expect(await hook()).toBe('');
  await other.tell({ from: peer.id, person: 'ann', body: 'An unrelated update' });
  expect(await hook()).toBe(INBOX_HINT);
  const owner = new HubClient({ url: env.COMMS_URL, token: (await client.claimOwnerKey()).ownerKey });
  await owner.answerDecision(message.id, 'Keep offset until launch.');
  expect(await hook()).toBe('');
  expect((await client.attention(session.id)).decisions).toBe(0);
});

it('Claude Code leaves routed decisions off the live channel and keeps prompts free of decision text', async () => {
  const { client, peer, other, env } = app;
  const pid = process.pid;
  const answer = vi.fn(async () => ({ text: 'must not run' }));
  const notification = vi.fn();
  const adapter = claudeAdapter({ env: { ...env, CLAUDE_CODE_SESSION_ID: 'native' }, pid, channel: true,
    forkRunner: { agent: 'claude-code', answer } });
  const key = await adapter.sessionKey();
  const session = await client.registerSession({ key, agent: 'claude-code' });
  const context: AdapterContext = { key, session, client, log: vi.fn(), mcp: { notification } as unknown as AdapterContext['mcp'] };
  const hook = async (event: string) => (await runClaudeHook(event, '{"session_id":"native"}', { env, pid })).stdout;
  const ask = () => other.tell({ from: peer.id, person: 'ann', kind: 'decision', body: choice });
  const { message } = await ask();
  await client.ack(session.id, { ids: [message!.id] });
  await ask();
  await hook('SessionStart');
  await adapter.start!(context);
  try {
    const { messages } = await client.inbox(session.id);
    expect(messages).toHaveLength(1);
    await adapter.unread!(messages, context);
    expect(await adapter.deliver!(messages[0]!, context)).toBe('none');
    await vi.waitFor(() => expect(readRunState(pid, env)?.review?.decisions).toBe(true));
    expect(await hook('PostToolUse')).toBe('');
    const hint = await hook('UserPromptSubmit');
    expect(hint).toContain('comms decide');
    expect(hint).toContain('read_inbox');
    expect(hint).not.toContain(choice);
    expect(await hook('UserPromptSubmit')).toBe('');
    expect(notification).not.toHaveBeenCalled();
    expect(answer).not.toHaveBeenCalled();
  } finally { await adapter.stop!(); }
});

it('validates decision counts and ignores mail-only changes when a review digest is unavailable', () => {
  const base = { unread: 0, quiet: 0, tasks: 0, pending: 0, version: 'a', decisions: 1 };
  expect(reviewSignal(base)).toEqual(reviewSignal({ ...base, unread: 1, version: 'b' }));
  for (const decisions of [undefined, 0, -1, 0.5, Number.MAX_VALUE]) {
    expect(reviewHint(reviewSignal({ ...base, decisions }))).toBe('');
  }
});

it('clears a decision answered elsewhere without dropping new arrivals during the Claude probe', async () => {
  const { client, peer, other, env } = app;
  const pid = process.pid;
  const adapter = claudeAdapter({ env: { ...env, CLAUDE_CODE_SESSION_ID: 'cache' }, pid });
  const key = await adapter.sessionKey();
  const session = await client.registerSession({ key, agent: 'claude-code' });
  const context: AdapterContext = { key, session, client, log: vi.fn(), mcp: {} as AdapterContext['mcp'] };
  const { message } = await other.send({ from: peer.id, to: session.id, kind: 'decision', body: choice });
  const seen = (await client.inbox(session.id)).messages;
  const initial = await client.attention(session.id);
  const owner = new HubClient({ url: env.COMMS_URL, token: (await client.claimOwnerKey()).ownerKey });
  await owner.answerDecision(message.id, 'Wait for launch.');
  const cleared = await client.attention(session.id);
  expect(cleared.unread).toBe(0);
  const { message: next } = await other.send({ from: peer.id, to: session.id, kind: 'decision', body: 'And next month?' });
  const arrived = (await client.inbox(session.id)).messages;
  const probe = Promise.withResolvers<typeof cleared>();
  vi.spyOn(client, 'attention').mockResolvedValueOnce(initial).mockReturnValueOnce(probe.promise);
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  await adapter.start!(context);
  try {
    await adapter.unread!(seen, context);
    vi.advanceTimersByTime(15_000);
    expect(client.attention).toHaveBeenCalledTimes(2);
    await adapter.unread!([...seen, ...arrived], context);
    probe.resolve(cleared);
    await vi.waitFor(() => expect(readRunState(pid, env)?.unread.map(m => m.id)).toEqual([next.id]));
  } finally { await adapter.stop!(); }
});
