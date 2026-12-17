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
import type { Session, Tell } from '../src/protocol.ts';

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

it('binds manager review to one decision and one approval key, rejects forged or changed state', async () => {
  const { id } = await incoming();
  const second = await incoming();
  const login = requireConfig();
  const desk = new Decisions(login, guard);
  expect(await desk.list()).toMatchObject({ enabled: false, items: [] });
  await enableTasks(login);
  const { proof } = (await desk.list(id)).items[0]!;
  const act = { type: 'answerDecision', id, body: choice, proof };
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
    for (const extra of [{ decisionAnswer: undefined }, { auto: true }, { from: { ...answer.message.from, id: 's_other' } }]) {
      const client = { sessionThread: async () => [{ ...answer.message, ...extra }] } as unknown as HubClient;
      expect(await questionAnswer(client, session.id, tell)).toBeUndefined();
    }
  } finally { await app.close(); await runtime.close(); }
});

it('supports asking a person and checking the confirmed answer from the CLI', async () => {
  const call = async (...args: string[]) => {
    const lines: string[] = [];
    const status = await runCli([...args, '--json'], { out: line => lines.push(line), err: vi.fn(), stdin: async () => '' });
    expect(status, lines.join(' ')).toBe(0);
    return JSON.parse(lines[0]!);
  };
  const { tell } = await call('tell', 'Jay', prompt, '--kind', 'decision');
  expect(tell.to.id).toBe(fx.peer.id);
  const jay = new HubClient({ url: fx.hub.url, token: (await fx.other.claimOwnerKey()).ownerKey });
  await jay.answerDecision(tell.messageId, choice);
  expect(await call('tells', tell.id)).toMatchObject({ answer: { decisionAnswer: true, automatic: false } });
  const sent = await call('send', fx.peer.id, prompt, '--kind', 'decision');
  expect(sent.message.kind).toBe('decision');
});
