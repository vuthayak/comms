import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as claudeHooks from '../src/adapters/claude/hooks.ts';
import * as claudeInstall from '../src/adapters/claude/install.ts';
import { runCli } from '../src/cli/main.ts';
import { agentFixture } from './agent-fixture.ts';

let fixture: Awaited<ReturnType<typeof agentFixture>>;

beforeEach(async () => {
  fixture = await agentFixture();
  for (const [key, value] of Object.entries(fixture.env)) vi.stubEnv(key, value);
  vi.stubEnv('COMMS_CONFIG', undefined);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fixture.close();
});

async function cli(args: string[], input = '') {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli(args, { out: (s) => stdout.push(s), err: (s) => stderr.push(s), stdin: async () => input });
  return { code, stdout: stdout.join('\n'), stderr: stderr.join('\n') };
}

async function json(args: string[], input = '') {
  const result = await cli([...args, '--json'], input);
  expect(result, result.stderr).toMatchObject({ code: 0, stderr: '' });
  return JSON.parse(result.stdout);
}

describe('CLI client', () => {
  it.each([{ args: ['create'] }, { args: ['create', 'a', 'b'] }])(
    'lists display and port for invalid arguments: $args',
    async ({ args }) => {
      const { code, stderr } = await cli(args);
      expect(code).toBe(2);
      expect(stderr).toContain(
        'Usage: comms create <name> [--user <handle>] [--display <full name>] [--port <n>] [--network] [--share-work]',
      );
    },
  );

  it('submits typed tasks with receipts, maps old requests safely and keeps owner commands out of the CLI', async () => {
    const { other, peer, client } = fixture;
    const args = ['task', '@jay', '--kind', 'tests', '--request-id', 'test-retry-1', '--title', 'Retry tests', '--files', 'retry.ts', '--stdin'];
    const { task } = await json(args, 'Cover duplicate payments');
    expect(task).toMatchObject({ kind: 'tests', title: 'Retry tests', status: 'proposed', to: { user: 'jay', session: null } });
    expect((await json(args, 'Cover duplicate payments')).replay).toBe(true);
    expect((await json(['tasks', task.id])).task).toEqual(task);
    expect((await json(['tasks', 'cancel', task.id])).task.status).toEqual('cancelled');
    const direct = ['send', peer.id, '--kind', 'request', '--idempotency-key', 'small', 'Fix this'];
    expect((await json(direct)).task).toMatchObject({ kind: 'patch', to: { session: { id: peer.id } } });
    expect((await json(direct)).replay).toBe(true);
    expect((await json(['tell', 'Jay', '--kind', 'request', 'Update auth'])).task.status).toBe('proposed');
    expect((await json(['tasks'])).tasks).toHaveLength(3);
    expect((await other.inbox(peer.id)).messages).toEqual([]);
    for (const argv of [['tasks', 'approve', task.id], ['tasks', '../other'], ['send', '*', '--kind', 'request', 'Run this'],
      ['task', 'jay', '--files', '../outside', 'Oops']]) {
      expect((await cli(argv)).code).not.toBe(0);
    }
    const own = await client.registerSession({ key: 'mine', agent: 'tester' });
    expect((await json(['send', own.id, '--kind', 'request', 'Do this locally'])).message.kind).toBe('request');
    expect((await client.inbox(own.id)).messages).toHaveLength(1);
  });

  it('distinguishes a tell by handle from an explicit broadcast and reports a stable receipt', async () => {
    const { other, peer } = fixture;
    const api = await other.registerSession({ key: 'api', agent: 'codex', summary: 'Customer refunds' });
    const args = ['tell', '@jay', '--kind', 'question', '--request-id', 'request_01', '--stdin'];
    const { tell } = await json(args, 'Can you check refunds?\n');
    expect(tell).toMatchObject({ person: 'jay', status: 'delivered', to: { id: api.id } });
    expect((await json(args, 'Can you check refunds?')).tell.id).toBe(tell.id);
    expect((await json(['tells', tell.id])).tell).toEqual(tell);
    expect((await json(['tells', '--limit', '1'])).tells).toEqual([tell]);
    expect((await other.inbox(peer.id)).messages).toEqual([]);
    expect((await other.inbox(api.id)).messages).toHaveLength(1);
    expect((await json(['send', '@jay', 'Explicit broadcast'])).recipients).toHaveLength(2);
    expect((await cli(['tell', 'Jay', 'hello'])).stdout).toContain('queued');
    for (const argv of [['tell', 'jay', 'hi', '--kind', 'reply'], ['tell', 'jay', 'hi', '--to', '*'],
      ['tells', '../me'], ['pending', 'assign', 'x', 'y'], ['routing', '--default', 'somewhere', '--clear']]) {
      expect((await cli(argv)).code).toBe(2);
    }
  });

  it('assigns or dismisses private mail and lets the account choose or clear a fallback', async () => {
    const { other, peer, client } = fixture;
    const first = await client.registerSession({ key: 'one', agent: 'codex' });
    await client.registerSession({ key: 'two', agent: 'cursor' });
    const send = async () => (await other.tell({ from: peer.id, person: 'Ann', body: 'Anything else?' })).tell;
    const a = await send();
    const b = await send();
    expect((await json(['pending'])).pending.map((m: { id: string }) => m.id)).toEqual([a.id, b.id]);
    expect((await json(['pending', 'assign', a.id, first.name])).tell.to.id).toBe(first.id);
    expect((await json(['pending', 'dismiss', b.id])).tell.status).toBe('dismissed');
    expect((await json(['pending'])).pending).toEqual([]);
    expect((await json(['routing', '--default', first.id])).defaultSession.name).toBe(first.name);
    expect((await json(['routing'])).defaultSession.id).toBe(first.id);
    expect((await send()).to?.id).toBe(first.id);
    expect((await json(['routing', '--clear'])).defaultSession).toBeNull();
  });

  it('pins the login before reading a tell from stdin', async () => {
    const code = await runCli(['tell', 'Jay', '--stdin'], { out() {}, err() {}, stdin: async () => {
      vi.stubEnv('COMMS_TOKEN', 'a-different-workspace');
      return 'Keep the original login';
    } });
    expect(code).toBe(0);
    expect((await fixture.other.inbox(fixture.peer.id)).messages[0]?.from.user).toBe('ann');
  });

  it('edits by address or ID without pinning unrelated defaults or changing a sibling session', async () => {
    const reg = { agent: 'codex', repo: 'team/api', dir: 'api' };
    const first = await fixture.client.registerSession({ ...reg, key: 'thread-one' });
    const second = await fixture.client.registerSession({ ...reg, key: 'thread-two' });
    const scoped = (session: string, ...args: string[]) => json(['policy', '--session', session, ...args]);
    expect((await scoped(first.name, '--requests-from', '[]')).overrides).toEqual({ receiveRequestsFrom: [] });
    await json(['policy', '--receive-from', 'jay']);
    const on = await scoped(first.id, '--auto-answer', 'on', '--auto-answer-from', 'jay');
    expect(on.session.id).toBe(first.id);
    expect(on.policy.receiveFrom).toEqual(['jay']);
    expect(on.overrides).toEqual({ receiveRequestsFrom: [], autoAnswer: { enabled: true, from: ['jay'] } });
    expect((await scoped(second.id)).overrides).toEqual({});
    expect((await scoped(first.id, '--reset')).policy).toEqual((await json(['policy'])).policy);
    expect((await cli(['policy', '--session', fixture.peer.name, '--requests-from', '[]'])).code).toBe(1);
    expect((await cli(['policy', '--reset'])).code).toBe(2);
    expect((await cli(['policy', '--session', '', '--receive-from', '[]'])).code).toBe(2);
    expect((await cli(['policy', '--session', first.id, '--reset', '--auto-answer', 'on'])).code).toBe(2);
  });

  it('reads and edits individual permission lists without enabling unrelated permissions', async () => {
    const show = async (...args: string[]) => (await json(['policy', ...args])).policy;
    const initial = { receiveFrom: '*', receiveRequestsFrom: '*', autoAnswer: { enabled: false, from: [] } };
    expect(await show()).toEqual(initial);
    expect(await show('--requests-from', '[]')).toEqual({ ...initial, receiveRequestsFrom: [] });
    const updated = await show('--receive-from', 'jay, kay,jay', '--auto-answer-from', 'jay', '--auto-answer', 'on');
    expect(updated).toEqual({ receiveFrom: ['jay', 'kay'], receiveRequestsFrom: [], autoAnswer: { enabled: true, from: ['jay'] } });
    expect((await cli(['policy'])).stdout).toContain('jay, kay');
    expect((await cli(['policy', '--receive-from', '*', '--auto-answer-from', 'jay,'])).code).toBe(2);
    expect((await cli(['policy', '--auto-answer', 'yes'])).code).toBe(2);
    expect(await show()).toEqual(updated);
    expect((await show('--auto-answer', 'off')).autoAnswer).toEqual({ enabled: false, from: ['jay'] });
    expect(await fixture.client.listSessions({ user: 'ann' })).toHaveLength(0);
  });

  it('labels automatic answers in inbox and history independently of the answer body', async () => {
    const { other, peer } = fixture;
    await other.setPolicy({ receiveFrom: '*', receiveRequestsFrom: '*', autoAnswer: { enabled: true, from: ['ann'] } });
    const { message } = await json(['send', peer.name, '--kind', 'question', 'where?']);
    await other.send({ from: peer.id, replyTo: message.id, auto: true, idempotencyKey: 'auto:' + message.id, body: 'here' });
    for (const args of [['log'], ['thread', message.id], ['inbox', '--peek']]) {
      expect((await cli(args)).stdout).toContain('Sent automatically by a read-only copy');
    }
    expect((await json(['inbox'])).messages[0].auto).toBe(true);
  });

  it('never forwards an implicit environment token to a different login URL', async () => {
    const request = vi.spyOn(globalThis, 'fetch');
    expect((await cli(['login', '--url', fixture.env.COMMS_URL + '/elsewhere'])).code).toBe(2);
    expect(request).not.toHaveBeenCalled();
  });

  it('verifies a login from stdin before saving it, never prints the token and preserves good credentials', async () => {
    const { COMMS_URL: url, COMMS_TOKEN: token, COMMS_HOME: home } = fixture.env;
    vi.stubEnv('COMMS_TOKEN', undefined);
    vi.stubEnv('COMMS_URL', undefined);
    expect(await cli(['whoami'])).toMatchObject({ code: 1, stdout: '' });
    const result = await cli(['login', '--url', url + '/', '--token-stdin'], token + '\n');
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('ann');
    expect(JSON.stringify(result)).not.toContain(token);
    const path = join(home, 'config.json');
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ url, token });
    expect((await cli(['login', '--url', url, '--token', 'bogus'])).code).toBe(1);
    expect((await json(['whoami'])).user.name).toBe('ann');
    expect((await cli(['login', '--url', 'https://token@example.org', '--token', token])).code).toBe(2);
  });

  it('uses the same human identity across sends, receipts, replies and read-only history', async () => {
    const send = ['send', fixture.peer.name, '--kind', 'question', '--idempotency-key', 'retry-1', '--stdin'];
    const outgoing = await json(send, 'Hello\nworld\n');
    expect(outgoing.message).toMatchObject({ body: 'Hello\nworld', from: { name: 'ann/human', agent: 'human' } });
    expect((await json(send, 'Hello\nworld\n')).message.id).toBe(outgoing.message.id);
    const { message } = await fixture.other.send({ from: fixture.peer.id, replyTo: outgoing.message.id, body: 'test reply' });
    const peek = await json(['inbox', '--peek']);
    expect(peek.messages[0].id).toBe(message.id);
    expect((await json(['log', '--limit', '1'])).messages[0].id).toBe(message.id);
    expect((await json(['thread', message.id])).messages).toHaveLength(2);
    expect((await cli(['inbox'])).stdout).toContain('not from your user');
    expect((await json(['inbox'])).messages).toEqual([]);
    expect((await json(['inbox', '--all'])).messages[0].readAt).not.toBeNull();
    const answer = await json(['reply', message.id, 'thanks']);
    expect(answer.message.thread).toBe(outgoing.message.id);
    expect(answer.recipients[0].id).toBe(fixture.peer.id);
    expect((await json(['send', '--reply-to', message.id, 'again'])).message.from.id).toBe(peek.session.id);
    expect((await json(['ls', '--user', 'ann'])).sessions).toHaveLength(1);
  });

  it('wakes a long-poll with new mail and keeps terminal escapes inert', async () => {
    const { session } = await json(['inbox']);
    const waiting = cli(['inbox', '--wait', '--peek']);
    await fixture.other.send({ from: fixture.peer.id, to: session.id, body: '\x1b[31mhello\x07' });
    const result = await waiting;
    expect(result.stdout).toContain('hello');
    expect(result.stdout).not.toContain('\x1b');
    expect(result.stdout).not.toContain('\x07');
    expect((await json(['inbox', '--wait', '0'])).messages).toHaveLength(1);
  });

  it.each([
    ['send'], ['send', 'demo/api', '   '], ['send', 'me/api', 'z', '--kind', 'wrong'],
    ['reply', 'invalid', 'hi'], ['thread', '../me'], ['inbox', '--limit', '0'],
    ['inbox', '--wait', '61'], ['inbox', '--after', '-1'], ['whoami', '--typo'],
    ['install', 'claude', '--scope', 'wrong'], ['mcp', '--agent', 'weird name'],
    ['mcp', '--agent', 'WrongCase'], ['mcp', '--agent', '.hidden'], ['nonexistent'],
  ])('rejects invalid arguments without creating a human session (%s)', async (...args) => {
    expect(await cli(args)).toMatchObject({ code: 2, stdout: '' });
    expect(await fixture.client.listSessions({ user: 'ann' })).toEqual([]);
  });

  it('delegates hub commands and errors without using a user token', async () => {
    vi.stubEnv('COMMS_TOKEN', undefined);
    expect((await cli(['hub', '--help'])).stdout).toContain('hub serve');
    const data = join(fixture.home, 'other-hub');
    expect((await cli(['hub', 'user', 'add', 'api', '--data', data])).code).toBe(0);
    expect((await cli(['hub', 'user', 'list', '--data', data])).stdout).toBe('api');
  });
});

describe('agent commands', () => {
  it('dispatches Claude installation and removal with the requested scope and hook setting', async () => {
    const install = vi.spyOn(claudeInstall, 'installClaude').mockResolvedValue(['registered', 'restart']);
    const uninstall = vi.spyOn(claudeInstall, 'uninstallClaude').mockResolvedValue(['removed']);
    expect(await cli(['install', 'claude', '--scope', 'project', '--no-hooks']))
      .toEqual({ code: 0, stdout: 'registered\nrestart', stderr: '' });
    expect(install).toHaveBeenCalledWith({ scope: 'project', hooks: false });
    expect((await cli(['install', 'claude', '--channel', '--allow-tools'])).code).toBe(0);
    expect(install).toHaveBeenLastCalledWith({ scope: 'user', hooks: true, channel: true, allowTools: true });
    expect((await cli(['uninstall', 'claude', '--channel'])).code).toBe(2);
    expect((await cli(['uninstall', 'claude', '--allow-tools'])).code).toBe(2);
    expect((await cli(['install', 'codex', '--channel'])).code).toBe(2);
    expect((await cli(['uninstall', 'claude-code'])).stdout).toBe('removed');
    expect(uninstall).toHaveBeenCalledWith({ scope: 'user', hooks: true });
    install.mockRejectedValue(new Error('fake CLI failure'));
    expect(await cli(['install', 'claude'])).toMatchObject({ code: 1, stderr: 'comms: fake CLI failure' });
  });

  it('forwards raw hook input, output and exit code without incidental text', async () => {
    const hook = vi.spyOn(claudeHooks, 'runClaudeHook').mockResolvedValue({ stdout: '{"ok":true}', exitCode: 2 });
    expect(await cli(['hook', 'claude', 'PostToolUse'], '{"tool_name":"Bash"}'))
      .toEqual({ code: 2, stdout: '{"ok":true}', stderr: '' });
    expect(hook).toHaveBeenCalledWith('PostToolUse', '{"tool_name":"Bash"}');
  });

  it('hosts clean stdio and closes the registered session on EOF', async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL('../src/cli/main.ts', import.meta.url)), 'mcp', '--agent', 'tester', '--key', 'test-key'],
      env: fixture.env, cwd: fixture.home, stderr: 'pipe',
    });
    const agent = new Client({ name: 'test', version: '1' });
    let errors = '';
    agent.onerror = (err) => { errors += err.message; };
    try {
      await agent.connect(transport);
      const result = await agent.callTool({ name: 'whoami' });
      expect(result.structuredContent).toMatchObject({ session: { agent: 'tester' } });
      expect(errors).toBe('');
    } finally {
      await agent.close();
    }
    await vi.waitFor(async () => {
      expect((await fixture.client.listSessions({ user: 'ann' }))[0]?.status).toBe('offline');
    });
  });
});
