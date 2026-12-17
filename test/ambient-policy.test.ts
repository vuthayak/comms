import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../src/cli/main.ts';
import type { Policy, SessionPolicyOverrides } from '../src/protocol.ts';
import { agentFixture } from './agent-fixture.ts';

let app: Awaited<ReturnType<typeof agentFixture>>;

beforeEach(async () => {
  app = await agentFixture();
  for (const [key, value] of Object.entries(app.env)) vi.stubEnv(key, value);
  vi.stubEnv('COMMS_CONFIG', undefined);
  return async () => {
    vi.unstubAllEnvs();
    await app.close();
  };
});

async function command(...args: string[]) {
  const lines: string[] = [];
  const code = await runCli(['policy', ...args], {
    out: line => lines.push(line), err: line => lines.push(line), stdin: async () => '',
  });
  return { code, output: lines.join('\n') };
}

async function edit(...args: string[]) {
  const result = await command(...args, '--json');
  expect(result.code, result.output).toBe(0);
  return JSON.parse(result.output) as { policy: Policy; overrides?: SessionPolicyOverrides };
}

describe('comms policy --auto-answer-routed', () => {
  it('requires separate consent for questions addressed by name and enforces revocation immediately', async () => {
    const { client, other, peer } = app;
    const session = await client.registerSession({ key: 'one', agent: 'claude-code' });
    const ask = async () => {
      const { tell } = await other.tell({ from: peer.id, person: 'ann', kind: 'question', body: 'Which branch?' });
      expect(tell.to?.id).toBe(session.id);
      return tell.messageId!;
    };
    const check = (id: string) => client.autoAnswerCheck(session.id, id);
    const direct = { enabled: true, from: ['jay'] };
    expect((await edit('--auto-answer', 'on', '--auto-answer-from', 'jay')).policy.autoAnswer).toEqual(direct);
    const before = await ask();
    expect(await check(before)).toMatchObject({ allowed: false, code: 'not_marked' });
    expect((await edit('--auto-answer-routed', 'on')).policy.autoAnswer).toEqual({ ...direct, routed: true });
    expect((await command()).output).toMatch(/routed questions.*included/i);
    expect(await check(before)).toMatchObject({ allowed: false, code: 'not_marked' });
    const eligible = await ask();
    expect(await check(eligible)).toMatchObject({ allowed: true });
    expect((await edit('--auto-answer-routed', 'off')).policy.autoAnswer).toEqual({ ...direct, routed: false });
    expect(await check(eligible)).toMatchObject({ allowed: false, code: 'not_allowed' });
    const { message } = await other.send({ from: peer.id, to: session.id, kind: 'question', body: 'Which branch?' });
    expect(await check(message.id)).toMatchObject({ allowed: true });
  });

  it('never enables answers or adds senders implicitly, and preserves consent through other edits', async () => {
    const optedIn = (await edit('--auto-answer-routed', 'on')).policy.autoAnswer;
    expect(optedIn).toEqual({ enabled: false, from: [], routed: true });
    await edit('--auto-answer-from', 'jay');
    await edit('--auto-answer', 'on');
    await edit('--requests-from', '[]');
    expect((await app.client.getPolicy()).autoAnswer).toEqual({ enabled: true, from: ['jay'], routed: true });
    expect((await edit('--auto-answer', 'off')).policy.autoAnswer).toEqual({ ...optedIn, from: ['jay'] });
  });

  it('scopes the override to one conversation and returns to live defaults on reset', async () => {
    const register = (key: string) => app.client.registerSession({ key, agent: 'codex', repo: 'team/api' });
    const one = await register('one');
    const two = await register('two');
    const defaults = (await edit('--auto-answer', 'on', '--auto-answer-from', 'jay', '--auto-answer-routed', 'on')).policy;
    const scoped = { ...defaults.autoAnswer, routed: false };
    expect((await edit('--session', one.name, '--auto-answer-routed', 'off')).overrides).toEqual({ autoAnswer: scoped });
    await edit('--session', one.id, '--auto-answer-from', 'kay');
    expect((await app.client.getSessionPolicy(one.id)).overrides).toEqual({ autoAnswer: { ...scoped, from: ['kay'] } });
    expect((await app.client.getSessionPolicy(two.id)).policy).toEqual(defaults);
    expect(await app.client.getPolicy()).toEqual(defaults);
    expect((await edit('--session', one.id, '--reset')).overrides).toEqual({});
    expect((await app.client.getSessionPolicy(one.id)).policy).toEqual(defaults);
    await edit('--auto-answer-routed', 'off');
    expect((await app.client.getSessionPolicy(one.id)).policy.autoAnswer.routed).toBe(false);
  });

  it('rejects invalid options, conflicting reset and changes to a teammate’s session without writing', async () => {
    const one = await app.client.registerSession({ key: 'one', agent: 'codex' });
    const initial = await app.client.getPolicies();
    expect((await command('--auto-answer-routed', 'yes', '--receive-from', '[]')).code).toBe(2);
    expect((await command('--session', one.id, '--reset', '--auto-answer-routed', 'on')).code).toBe(2);
    expect((await command('--session', app.peer.id, '--auto-answer-routed', 'on')).code).toBe(1);
    expect(await app.client.getPolicies()).toEqual(initial);
    expect((await app.other.getSessionPolicy(app.peer.id)).overrides).toEqual({});
  });
});
