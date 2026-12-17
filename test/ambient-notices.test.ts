import { beforeEach, expect, it, vi } from 'vitest';
import { INBOX_HINT, runCodexHook } from '../src/adapters/codex/hooks.ts';
import { codexKey } from '../src/adapters/codex/index.ts';
import { HubClient } from '../src/client.ts';
import { autoAnswer, type ForkRunner } from '../src/fork.ts';
import { DEFAULT_POLICY } from '../src/protocol.ts';
import { agentFixture } from './agent-fixture.ts';

let app: Awaited<ReturnType<typeof agentFixture>>;

beforeEach(async () => {
  app = await agentFixture();
  return () => app.close();
});

async function conversation() {
  const { client, other, peer, env, home } = app;
  const thread = 'notice-test';
  const registration = { key: codexKey(thread), agent: 'codex' };
  let now = 0;
  async function hook(event = 'UserPromptSubmit') {
    // Advance beyond the post-tool debounce on every call, including quiet checks.
    now += 4000;
    const input = JSON.stringify({ hook_event_name: event, session_id: thread, cwd: home });
    const { stdout, exitCode } = await runCodexHook(event, input, { env, now: () => now });
    expect(exitCode).toBe(0);
    if (!stdout) return '';
    const { hookSpecificOutput } = JSON.parse(stdout);
    expect(hookSpecificOutput.hookEventName).toBe(event);
    return hookSpecificOutput.additionalContext as string;
  }
  expect(await hook('SessionStart')).toBe('');
  const session = await client.registerSession(registration);
  const context = { client, session, log: vi.fn() };
  const note = async () => (await other.tell({ from: peer.id, person: 'ann', body: 'Quiet update' })).message!;
  const question = async (routed: boolean) => {
    await client.setPolicy({ ...DEFAULT_POLICY, autoAnswer: { enabled: true, from: ['jay'], routed } });
    const ask = { from: peer.id, kind: 'question' as const, body: 'Which version is deployed?' };
    if (routed) await other.tell({ ...ask, person: 'ann' });
    else await other.send({ ...ask, to: session.id });
    const [item] = (await client.inbox(session.id)).messages;
    expect(item).toMatchObject({ kind: 'question', autoAnswer: true });
    return item!;
  };
  return { hook, note, question, context, registration };
}

it('mentions a long quiet inbox once, independently of read receipts and changes to the review queue', async () => {
  const { hook, note, context: { session } } = await conversation();
  const { client, other, peer } = app;
  for (let i = 0; i < 20; i++) await note();
  const last = await note();
  expect(await client.attention(session.id)).toMatchObject({ unread: 21, quiet: 21, mailSeq: last.seq });
  expect(await hook('PostToolUse')).toBe('');
  expect(await hook()).toBe(INBOX_HINT);
  expect(await hook()).toBe('');
  await client.ack(session.id, { ids: [last.id] });
  expect(await hook()).toBe('');

  const { task } = await other.createTask({
    from: peer.id, session: session.id, kind: 'review', title: 'Private task title',
    body: 'Private task instructions', requestId: 'notice-test-1',
  });
  expect(await hook('PostToolUse')).toBe('');
  const review = await hook();
  expect(review).toContain('comms review');
  expect(review).not.toContain(INBOX_HINT);
  expect(review).not.toContain('Private task');
  expect(await hook()).toBe('');
  await other.cancelTask(task.id, { from: peer.id });
  expect(await hook()).toBe('');
  await note();
  expect(await hook()).toBe(INBOX_HINT);
  expect(await hook()).toBe('');
});

it.each(['direct', 'routed'])('defers a claimed %s question and mentions it once if it returns behind newer mail', async (mode) => {
  const { hook, question, note, context } = await conversation();
  const { client, session } = context;
  const item = await question(mode === 'routed');
  expect(await hook('PostToolUse')).toBe('');

  // Hold the copy at the model boundary. All claims, hints and receipts use the real hub.
  const pending = Promise.withResolvers<{ text: string }>();
  const answer = vi.fn<ForkRunner['answer']>(() => pending.promise);
  const outcome = autoAnswer(item, context, { agent: 'codex', answer }, { env: app.env });
  try {
    await vi.waitFor(() => expect(answer).toHaveBeenCalledTimes(1));
    expect(await client.attention(session.id)).toMatchObject({ unread: 1, mailSeq: 0 });
    expect(await hook()).toBe('');
    const newer = await note();
    expect(await hook()).toBe(INBOX_HINT);
    expect(await hook()).toBe('');
    await client.ack(session.id, { ids: [newer.id] });
    expect(await hook()).toBe('');
  } finally {
    pending.resolve({ text: 'DECLINE: ask the person' });
    await outcome;
  }
  expect(await outcome).toBe('declined');
  expect((await client.attention(session.id)).returnedSeq).toBeGreaterThan(0);
  expect(await hook('PostToolUse')).toBe('');
  expect(await hook()).toBe(INBOX_HINT);
  expect(await hook()).toBe('');
  await client.ack(session.id, { ids: [item.id] });
  expect(await hook()).toBe('');
});

it('does not prompt for a successful answer while its read receipt is still pending', async () => {
  const { question, hook, context } = await conversation();
  const { client, session } = context;
  const item = await question(true);
  const answer = vi.fn(async () => ({ text: 'Version 2.' }));
  expect(await autoAnswer(item, context, { agent: 'codex', answer }, { env: app.env })).toBe('answered');
  expect((await app.other.inbox(app.peer.id)).messages).toMatchObject([{ replyTo: item.id, auto: true }]);
  expect(await client.attention(session.id)).toMatchObject({ unread: 1, mailSeq: 0, returnedSeq: 0 });
  expect(await hook()).toBe('');
  await client.ack(session.id, { ids: [item.id] });
  expect(await hook()).toBe('');
});

it.each(['declined', 'failed'])('never spends a second model call on a replayed %s question', async (expected) => {
  const { question, context, registration } = await conversation();
  const { env, client, other, peer } = app;
  const item = await question(true);
  const answer = vi.fn<ForkRunner['answer']>(async () => {
    if (expected === 'failed') throw new Error('copy unavailable');
    return { text: 'DECLINE: ask the person' };
  });
  expect(await autoAnswer(item, context, { agent: 'codex', answer }, { env })).toBe(expected);
  await client.closeSession(context.session.id);

  // No in-memory adapter state survives a re-registration in another client.
  const fresh = new HubClient({ url: env.COMMS_URL, token: env.COMMS_TOKEN });
  const session = await fresh.registerSession(registration);
  expect(session.id).toBe(context.session.id);
  const [replay] = (await fresh.inbox(session.id)).messages;
  expect(replay).toMatchObject({ id: item.id, autoAnswer: true, readAt: null });
  const second = vi.fn<ForkRunner['answer']>().mockResolvedValue({ text: 'Must never be sent' });
  const result = await autoAnswer(replay!, { client: fresh, session, log: vi.fn() }, { agent: 'codex', answer: second }, { env });
  expect(result).toBe('skipped');
  expect(answer).toHaveBeenCalledTimes(1);
  expect(second).not.toHaveBeenCalled();
  expect((await other.inbox(peer.id)).messages).toEqual([]);
});
