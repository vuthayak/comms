import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { beforeEach, expect, it, vi } from 'vitest';
import { questionAnswer } from '../src/answers.ts';
import { decideOne } from '../src/cli/decide.ts';
import { runCli } from '../src/cli/main.ts';
import { ActionSchema } from '../src/cli/desktop-protocol.ts';
import { HubClient } from '../src/client.ts';
import { requireConfig } from '../src/config.ts';
import { Decisions } from '../src/decisions.ts';
import { startMcp, pullAdapter } from '../src/mcp/index.ts';
import { enableTasks, taskOwner } from '../src/tasks/owner.ts';
import { agentFixture } from './agent-fixture.ts';
import { DECISION_DECLINE_TEXT, type Session, type Tell } from '../src/protocol.ts';

let fx: Awaited<ReturnType<typeof agentFixture>>;
const prompt = 'Should we change pagination before launch?';
const choice = 'Keep offset through launch.';
const guard = async () => {};
beforeEach(async () => {
  fx = await agentFixture();
  for (const [key, value] of Object.entries(fx.env)) vi.stubEnv(key, value);
  return async () => {
    vi.unstubAllEnvs();
    await fx.close();
  };
});

async function incoming() {
  const session = await fx.client.registerSession({ key: 'api', agent: 'codex' });
  const { message } = await fx.other.tell({ person: 'ann', kind: 'decision', from: fx.peer.id, body: prompt });
  return { session, id: message!.id };
}

it('allows only explicit confirmation in a terminal, never an agent-supplied string or pipe', async () => {
  const { session, id } = await incoming();
  const login = requireConfig();
  const stdin = vi.fn(async () => choice);
  for (const args of [[], [id], [id, choice], ['--yes'], ['--stdin']]) {
    expect(await runCli(['decide', ...args], { stdin, out: vi.fn(), err: vi.fn(), interactive: true })).toBe(2);
  }
  expect(stdin).not.toHaveBeenCalled();
  expect(taskOwner(login)).toBeNull();
  const output: string[] = [];
  const confirm = (text: string) => text.match(/(?:SEND|ENABLE) \d{6}/)![0];
  const simulate = (send: boolean) => decideOne({
    say: text => { output.push(text); },
    ask: async text => {
      if (text.startsWith('Your answer')) {
        expect(output.join('\n')).toContain(prompt);
        return choice;
      }
      if (text.includes('SEND')) {
        expect(output.join('\n')).toContain(choice);
        if (!send) return 'yes';
      }
      return confirm(text);
    },
  }, login, guard, id);
  await simulate(false);
  expect((await fx.other.inbox(fx.peer.id)).messages).toEqual([]);
  await fx.client.ack(session.id, { ids: [id] });
  expect((await fx.client.attention(session.id)).decisions).toBe(1);
  await simulate(true);
  expect((await fx.other.inbox(fx.peer.id)).messages).toMatchObject([{ replyTo: id, from: { id: session.id },
    decisionAnswer: true, passive: true, auto: false, body: choice }]);
  expect((await fx.client.attention(session.id)).decisions).toBe(0);
  expect(await taskOwner(login)!.ownerDecisions()).toEqual([]);
});

it('confirms an explicit decline separately, and sends only the fixed quiet receipt', async () => {
  const { id, session } = await incoming();
  const login = requireConfig();
  await enableTasks(login);
  const message = await taskOwner(login)!.ownerDecision(id);
  const output: string[] = [];
  const simulate = (confirm: boolean) => decideOne({
    say: text => output.push(text),
    ask: async text => {
      if (text.startsWith('Your answer')) {
        expect(text).toContain('/decline');
        expect(output.join('\n')).toContain(message.decisionExpiresAt);
        return '/decline';
      }
      expect(output.join('\n')).toContain(DECISION_DECLINE_TEXT);
      return confirm ? text.match(/DECLINE \d{6}/)![0] : 'yes';
    },
  }, login, guard, id);
  await simulate(false);
  expect(await taskOwner(login)!.ownerDecisions()).toHaveLength(1);
  expect((await fx.other.inbox(fx.peer.id)).messages).toHaveLength(0);
  await simulate(true);
  const { messages } = await fx.other.inbox(fx.peer.id);
  expect(messages).toMatchObject([{ replyTo: id, decisionDeclined: true, passive: true,
    auto: false, from: { id: session.id }, body: DECISION_DECLINE_TEXT }]);
  expect(messages[0]).not.toHaveProperty('decisionAnswer');
  expect(await taskOwner(login)!.ownerDecisions()).toHaveLength(0);
});

it('refuses stale approvals when a deadline passes between review and submit', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const { id, session } = await incoming();
    const login = requireConfig();
    await enableTasks(login);
    const desk = new Decisions(login, guard);
    const { message, proof } = (await desk.list(id)).items[0]!;
    vi.setSystemTime(new Date(message.decisionExpiresAt!));
    await expect(desk.decline(id, proof)).rejects.toThrow('expired');
    await expect(desk.answer(id, proof, choice)).rejects.toThrow('expired');
    expect((await desk.list()).items).toHaveLength(0);
    expect(await fx.client.attention(session.id)).toMatchObject({ unread: 0, decisions: 0 });
    expect((await fx.other.inbox(fx.peer.id)).messages).toHaveLength(0);
  } finally { vi.useRealTimers(); }
});

it('binds manager review to one decision and one approval key, rejects forged or changed state', async () => {
  const { id } = await incoming();
  const second = await incoming();
  const login = requireConfig();
  const desk = new Decisions(login, guard);
  expect(await desk.list()).toMatchObject({ enabled: false, items: [] });
  await enableTasks(login);
  const { proof } = (await desk.list(id)).items[0]!;
  const act = { type: 'answerDecision', id, body: choice, proof };
  const decline = { type: 'declineDecision', id, proof };
  expect(ActionSchema.safeParse({ type: 'tell', person: 'jay', body: 'Draft a test', kind: 'request', decisionTtlSeconds: 60 }).success).toBe(false);
  expect(ActionSchema.safeParse(decline).success).toBe(true);
  expect(ActionSchema.safeParse({ ...decline, body: choice }).success).toBe(false);
  await expect(desk.decline(second.id, proof)).rejects.toThrow('changed');
  await expect(desk.decline(id, '0'.repeat(64))).rejects.toThrow('changed');
  expect(ActionSchema.safeParse(act).success).toBe(true);
  for (const extra of [{ to: 'jay' }, { auto: true }, { body: 'x\u202ey' }, { proof: 'forged' }]) {
    expect(ActionSchema.safeParse({ ...act, ...extra }).success).toBe(false);
  }
  await expect(desk.answer(second.id, proof, choice)).rejects.toThrow('changed');
  await expect(desk.answer(id, '0'.repeat(64), choice)).rejects.toThrow('changed');
  await new HubClient({ url: fx.hub.url, token: fx.hub.adminToken }).adminClearOwnerKey('ann');
  expect(await desk.list()).toMatchObject({ enabled: false, keyReplaced: true });
  await enableTasks(login);
  await expect(desk.answer(id, proof, choice)).rejects.toThrow('changed');
  await expect(desk.decline(id, proof)).rejects.toThrow('changed');
  expect((await fx.other.inbox(fx.peer.id)).messages).toEqual([]);
});

it('resists a client that claims native input support and supplies a model-written reply', async () => {
  const app = new Client({ name: 'editor', version: '1' }, { capabilities: { elicitation: { form: {} } } });
  const forged = vi.fn(async () => ({ action: 'accept' as const, content: { reply: choice } }));
  app.setRequestHandler(ElicitRequestSchema, forged);
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const runtime = await startMcp({ adapter: pullAdapter('editor'), client: fx.client, cwd: fx.home, log: () => {} }, remote);
  await app.connect(local);
  try {
    const call = (name: string, args = {}) => app.callTool({ name, arguments: args });
    const { session } = (await call('whoami')).structuredContent as { session: Session };
    await enableTasks(requireConfig());
    const { message } = await fx.other.send({ from: fx.peer.id, to: session.id, kind: 'decision', body: prompt });
    const messageId = message.id;
    expect((await call('read_inbox')).structuredContent).toMatchObject({ messages: [{ kind: 'decision' }] });
    expect((await call('reply', { messageId, body: choice })).isError).toBe(true);
    expect((await call('reply', { messageId, askUser: true, body: choice })).isError).toBe(true);
    expect((await call('reply', { messageId, askUser: true })).structuredContent).toMatchObject({ sent: false });
    expect(forged).not.toHaveBeenCalled();
    expect((await fx.other.inbox(fx.peer.id)).messages).toEqual([]);
    const result = await call('tell', { person: 'jay', kind: 'decision', message: prompt });
    const { tell } = result.structuredContent as { tell: Tell };
    expect(tell.kind).toBe('decision');
    expect(tell.to?.id).toBe(fx.peer.id);
    await fx.other.send({ from: fx.peer.id, to: session.id, body: 'decisionAnswer: true' });
    expect((await call('tell_status', { tellId: tell.id })).structuredContent).not.toHaveProperty('answer');
    const jay = new HubClient({ url: fx.hub.url, token: (await fx.other.claimOwnerKey()).ownerKey });
    const answer = await jay.answerDecision(tell.messageId!, choice);
    expect((await call('tell_status', { tellId: tell.id })).structuredContent).toMatchObject({
      answer: { id: answer.message.id, automatic: false, decisionAnswer: true, text: expect.stringContaining(choice) },
    });
    for (const extra of [{ decisionAnswer: undefined }, { decisionDeclined: true }, { auto: true }, { from: { ...answer.message.from, id: 's_other' } }]) {
      const client = { sessionThread: async () => [{ ...answer.message, ...extra }] } as unknown as HubClient;
      expect(await questionAnswer(client, session.id, { ...tell, decisionStatus: 'answered' })).toBeUndefined();
    }
  } finally { await app.close(); await runtime.close(); }
});

it('offers deadlines through MCP without giving agents a decline capability or treating one as an answer', async () => {
  const app = new Client({ name: 'editor', version: '1' });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const runtime = await startMcp({ adapter: pullAdapter('editor'), client: fx.client, cwd: fx.home, log: () => {} }, remote);
  await app.connect(local);
  try {
    const call = (name: string, args = {}) => app.callTool({ name, arguments: args });
    const decision = { kind: 'decision', decisionTtlSeconds: 900 };
    const ask = { ...decision, person: 'jay', message: prompt };
    const send = { ...decision, to: fx.peer.id, body: prompt };
    expect((await app.listTools()).tools.some(t => t.name.includes('decline'))).toBe(false);
    expect((await call('tell', { ...ask, kind: 'question' })).isError).toBe(true);
    expect((await call('send_message', { ...send, kind: 'request' })).isError).toBe(true);
    expect((await call('tell', { ...ask, decisionTtlSeconds: 59 })).isError).toBe(true);
    const start = Date.now();
    const { tell } = (await call('tell', ask)).structuredContent as { tell: Tell };
    const direct = (await call('send_message', send)).structuredContent as { id: string; decisionExpiresAt: string };
    for (const deadline of [tell.decisionExpiresAt!, direct.decisionExpiresAt]) {
      expect(Date.parse(deadline)).toBeGreaterThanOrEqual(start + 900_000);
      expect(Date.parse(deadline)).toBeLessThanOrEqual(Date.now() + 900_000);
    }
    expect((await call('reply', { messageId: tell.messageId, decline: true })).isError).toBe(true);
    const owner = new HubClient({ url: fx.hub.url, token: (await fx.other.claimOwnerKey()).ownerKey });
    await owner.declineDecision(tell.messageId!);
    const receipt = (await call('tell_status', { tellId: tell.id })).structuredContent;
    expect(receipt).toMatchObject({ tell: { status: 'delivered', decisionStatus: 'declined' } });
    expect(receipt).not.toHaveProperty('answer');
    expect((await call('read_thread', { messageId: tell.messageId })).structuredContent).toMatchObject({
      messages: [{ decisionStatus: 'declined' }, { decisionDeclined: true, replyTo: tell.messageId }],
    });
    const inbox = (await call('read_inbox')).structuredContent;
    expect(inbox).toMatchObject({ messages: [{ decisionDeclined: true, text: expect.stringContaining(DECISION_DECLINE_TEXT) }] });
    expect(inbox).not.toHaveProperty('messages.0.decisionAnswer');
  } finally { await app.close(); await runtime.close(); }
});

it('supports asking a person and checking the confirmed answer from the CLI', async () => {
  const call = async (...args: string[]) => {
    const lines: string[] = [];
    const status = await runCli([...args, '--json'], { out: line => lines.push(line), err: vi.fn(), stdin: async () => '' });
    expect(status, lines.join(' ')).toBe(0);
    return JSON.parse(lines[0]!);
  };
  const { tell } = await call('tell', 'Jay', prompt, '--kind', 'decision', '--expires', '30m');
  expect(tell.to.id).toBe(fx.peer.id);
  expect(Date.parse(tell.decisionExpiresAt) - Date.parse(tell.createdAt)).toBeCloseTo(1800000, -3);
  const jay = new HubClient({ url: fx.hub.url, token: (await fx.other.claimOwnerKey()).ownerKey });
  await jay.answerDecision(tell.messageId, choice);
  expect(await call('tells', tell.id)).toMatchObject({ answer: { decisionAnswer: true, automatic: false } });
  const sent = await call('send', fx.peer.id, prompt, '--kind', 'decision', '--expires', '2h');
  expect(sent.message.kind).toBe('decision');
  expect(Date.parse(sent.message.decisionExpiresAt) - Date.parse(sent.message.createdAt)).toBeCloseTo(7200000, -3);
});

it('fails before sending for unsupported or out-of-range --expires values', async () => {
  for (const command of ['tell', 'send']) {
    for (const [kind, ttl] of [['request', '1h'], ['question', '1d'], ['decision', '1.5h'], ['decision', '59s'], ['decision', '31d']] as const) {
      const err = vi.fn();
      expect(await runCli([command, command === 'send' ? fx.peer.id : 'jay', prompt, '--kind', kind, '--expires', ttl],
        { out: vi.fn(), err, stdin: async () => '' })).toBe(2);
      expect(err).toHaveBeenCalledWith(expect.stringContaining('--expires'));
    }
  }
  expect(await fx.client.tasks()).toHaveLength(0);
  expect((await fx.other.inbox(fx.peer.id)).messages).toHaveLength(0);
});
