import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdapterContext } from '../src/adapter.ts';
import { claudeAdapter } from '../src/adapters/claude/index.ts';
import { readRunState } from '../src/adapters/claude/state.ts';
import { runBridge } from '../src/adapters/codex/bridge.ts';
import * as codexForks from '../src/adapters/codex/fork.ts';
import { codexAdapter, codexKey } from '../src/adapters/codex/index.ts';
import { CodexConnection } from '../src/adapters/codex/rpc.ts';
import { wantsAutoAnswer, type ForkRunner } from '../src/fork.ts';
import { DEFAULT_POLICY } from '../src/protocol.ts';
import { agentFixture } from './agent-fixture.ts';

let fixture: Awaited<ReturnType<typeof agentFixture>>;
const threadId = 'root';

beforeEach(async () => {
  fixture = await agentFixture();
  vi.stubEnv('COMMS_HOME', fixture.env.COMMS_HOME);
  vi.stubEnv('COMMS_CONFIG', undefined);
  vi.stubEnv('COMMS_AUTO_ANSWER', undefined);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fixture.close();
});

function allowAnswers(routed: boolean) {
  return fixture.client.setPolicy({ ...DEFAULT_POLICY, autoAnswer: { enabled: true, from: ['jay'], routed } });
}

async function ask() {
  const { other, peer } = fixture;
  const { message } = await other.tell({ from: peer.id, person: 'ann', kind: 'question', body: 'What is the page size?' });
  expect(message?.routed).toBe(true);
  return message!.id;
}

it('requires both delivery marks and a single destination before copying a quiet question', async () => {
  const { client, env } = fixture;
  const session = await client.registerSession({ key: codexKey(threadId), agent: 'codex' });
  await allowAnswers(true);
  await ask();
  const [item] = (await client.inbox(session.id)).messages;
  expect(wantsAutoAnswer(item!, env)).toBe(true);
  for (const fields of [
    { background: undefined }, { autoAnswer: false }, { kind: 'reply' }, { to: '*' }, { to: '@ann' },
    { routed: false, passive: true, background: false, to: session.id },
  ] as const) {
    expect(wantsAutoAnswer({ ...item!, ...fields }, env)).toBe(false);
  }
});

// Keep the actual hub's eligibility checks, delivery marks, replies and acknowledgements.
// Only the model and the live channel/turn are stand-ins.
describe.each(['claude-code', 'codex'] as const)('%s background delivery', (agent) => {
  async function setup() {
    const { client, home, env } = fixture;
    const answer = vi.fn<ForkRunner['answer']>().mockResolvedValue({ text: '25 entries.' });
    const runner = { agent, answer };
    vi.spyOn(codexForks, 'codexForkRunner').mockReturnValue(runner);
    const enqueue = vi.spyOn(CodexConnection.prototype, 'enqueue').mockResolvedValue(null);
    const notification = vi.fn();
    const adapter = agent === 'claude-code'
      ? claudeAdapter({
        channel: true, pid: process.pid, forkRunner: runner,
        env: { ...env, CLAUDE_CODE_SESSION_ID: 'native', COMMS_AUTO_ANSWER: process.env.COMMS_AUTO_ANSWER },
      })
      : codexAdapter({ threadId, socket: join(home, 'unused.sock') });
    const key = await adapter.sessionKey();
    const session = await client.registerSession({ key, agent });
    const log = vi.fn();
    const context: AdapterContext = { key, session, client, log, mcp: { notification } as unknown as AdapterContext['mcp'] };
    await adapter.start?.(context);
    const unread = async () => (await client.inbox(session.id)).messages;
    const deliver = async () => {
      const messages = await unread();
      expect(messages).toHaveLength(1);
      const item = messages[0]!;
      await adapter.unread?.(messages, context);
      expect(await adapter.deliver!(item, context)).toBe('none');
      return item;
    };
    const stop = async () => {
      await adapter.stop?.();
      expect(notification).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
    };
    return { answer, log, deliver, unread, stop };
  }

  it('answers a marked question and a quiet follow-up without waking the conversation', async () => {
    const { peer, other } = fixture;
    const { answer, deliver, unread, stop } = await setup();
    try {
      await allowAnswers(true);
      const id = await ask();
      expect(await deliver()).toMatchObject({ id, routed: true, autoAnswer: true, background: true });
      await vi.waitFor(async () => expect(await unread()).toEqual([]));
      const [reply] = (await other.inbox(peer.id)).messages;
      expect(reply).toMatchObject({ replyTo: id, auto: true, passive: true, kind: 'reply' });
      await other.send({ from: peer.id, replyTo: reply!.id, kind: 'question', body: 'And the max size?' });
      const next = await deliver();
      expect(next).toMatchObject({ passive: true, autoAnswer: true, background: true });
      await vi.waitFor(async () => expect(await unread()).toEqual([]));
      expect(answer).toHaveBeenCalledTimes(2);
      expect((await other.inbox(peer.id)).messages.map((m) => m.replyTo)).toEqual([id, next.id]);
    } finally { await stop(); }
  });

  it.each([
    { mode: 'direct only', checks: 0, copies: 0 },
    { mode: 'device opt-out', checks: 0, copies: 0 },
    { mode: 'revoked', checks: 1, copies: 0 },
    { mode: 'revoked during run', checks: 1, copies: 1 },
    { mode: 'decline', checks: 1, copies: 1 },
    { mode: 'failure', checks: 1, copies: 1 },
  ])('leaves mail unread and quiet on $mode, including replay', async ({ mode, checks, copies }) => {
    if (mode === 'device opt-out') vi.stubEnv('COMMS_AUTO_ANSWER', '0');
    const { client, other, peer } = fixture;
    const check = vi.spyOn(client, 'autoAnswerCheck');
    const { answer, deliver, unread, log, stop } = await setup();
    try {
      await allowAnswers(mode !== 'direct only');
      const id = await ask();
      if (mode === 'revoked') await allowAnswers(false);
      if (mode === 'revoked during run') answer.mockImplementation(async () => {
        await allowAnswers(false);
        return { text: 'This should never leave.' };
      });
      if (mode === 'decline') answer.mockResolvedValue({ text: 'DECLINE: requires approval' });
      if (mode === 'failure') answer.mockRejectedValue(new Error('copy unavailable'));
      log.mockClear();
      const item = await deliver();
      expect(item.background === true).toBe(mode !== 'direct only');
      if (checks) await vi.waitFor(() => expect(log).toHaveBeenCalled());
      await deliver();
      expect(check.mock.calls.filter(call => call[3] === 'claim')).toHaveLength(checks);
      expect(check.mock.calls.filter(call => call[3] === 'finish')).toHaveLength(copies);
      expect(answer).toHaveBeenCalledTimes(copies);
      if (agent === 'claude-code') {
        await vi.waitFor(() => expect(readRunState(process.pid, fixture.env)?.unread).toEqual([{ id, seq: item.seq, waiting: false }]));
      }
      expect((await unread()).map((m) => m.id)).toEqual([id]);
      expect((await other.inbox(peer.id)).messages).toEqual([]);
    } finally { await stop(); }
  });
});

it('keeps passive mail out of a mixed Codex bridge batch and handles the background question on its own event', async () => {
  const { client, other, peer, home } = fixture;
  const session = await client.registerSession({ key: codexKey(threadId), agent: 'codex' });
  const { message: root } = await client.tell({ from: session.id, person: 'jay', body: 'For later' });
  const { message: note } = await client.send({ from: session.id, to: peer.id, body: 'Direct' });
  const direct = (body: string) => other.send({ from: peer.id, replyTo: note.id, body });
  await direct('first');
  const { message: reply } = await other.send({ from: peer.id, replyTo: root!.id, body: 'A quiet reply' });
  const { message: followUp } = await other.send({ from: peer.id, replyTo: root!.id, kind: 'question', body: 'A quiet follow-up' });
  await allowAnswers(true);
  const question = await ask();
  await direct('last');

  const answer = vi.fn(async () => ({ text: '25 entries.' }));
  vi.spyOn(codexForks, 'codexForkRunner').mockReturnValue({ agent: 'codex', answer });
  const connection = new CodexConnection(join(home, 'unused.sock'));
  vi.spyOn(connection, 'loaded').mockResolvedValue([threadId]);
  vi.spyOn(connection, 'thread').mockResolvedValue({
    id: threadId, cwd: home, status: { type: 'active' }, model: 'test', modelProvider: 'offline',
  });
  const enqueue = vi.spyOn(connection, 'enqueue').mockResolvedValue({ threadId, turnId: 't1', output: '' });
  vi.spyOn(connection, 'confirmed').mockResolvedValue(true);
  const controller = new AbortController();
  const running = runBridge({ client, connection, threadId, signal: controller.signal, log: vi.fn() });
  try {
    await vi.waitFor(async () => {
      expect((await client.inbox(session.id)).messages.map((m) => m.id)).toEqual([reply.id, followUp.id]);
    }, { timeout: 3000 });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue.mock.calls[0]![1].map((m) => m.body)).toEqual(['first', 'last']);
    expect(answer).toHaveBeenCalledOnce();
    expect((await other.inbox(peer.id)).messages.at(-1)).toMatchObject({ replyTo: question, auto: true, passive: true });
  } finally {
    controller.abort();
    await running;
  }
});
