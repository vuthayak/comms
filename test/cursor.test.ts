import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { expect, it } from 'vitest';
import { CURSOR_MATCHER, cursorAdapter, cursorHook } from '../src/adapters/cursor/index.ts';
import type { Session, Tell } from '../src/protocol.ts';
import { agentFixture } from './agent-fixture.ts';

const hook = fileURLToPath(new URL('../src/adapters/cursor/hook-main.ts', import.meta.url));
const cli = fileURLToPath(new URL('../src/cli/main.ts', import.meta.url));
const event = (id: string, tool: string, args: object = {}) => ({
  hook_event_name: 'preToolUse', conversation_id: id, session_id: id, tool_name: 'MCP:comms_' + tool, tool_input: args,
});

it('overwrites caller-supplied chat IDs and accepts only fresh proofs for this tool and login', () => {
  const config = { url: 'http://localhost:12345', token: 'test-token' };
  const adapter = cursorAdapter(config);
  const input = event('native-conversation', 'whoami', { chat: 'supplied' });
  for (const tool_name of ['MCP:whoami', 'Shell', 'MCP:comms_whoami_other']) {
    expect(cursorHook({ ...input, tool_name }, config)).toEqual({});
  }
  expect(cursorHook(input, null)).toMatchObject({ permission: 'deny' });
  for (const conversation_id of [undefined, '', 'a/b', 'a\nb']) {
    expect(cursorHook({ ...input, conversation_id }, config)).toMatchObject({ permission: 'deny' });
  }
  const proof = (now?: number) => cursorHook(input, config, now).updated_input!.chat;
  const chat = proof();
  expect(chat).not.toBe('supplied');
  expect(chat).not.toContain(config.token);
  expect(chat).not.toContain(input.conversation_id);
  const tool = 'comms_whoami';
  for (const invalid of [undefined, 'supplied', chat + 'x', proof(Date.now() - 120_000), proof(Date.now() + 60_000)]) {
    expect(() => adapter.sessionKey({ chat: invalid, tool })).toThrow(/identify this chat/);
  }
  for (const other of [{ ...config, url: config.url + '/alt' }, { ...config, token: 'another' }]) {
    expect(() => cursorAdapter(other).sessionKey({ chat, tool })).toThrow(/identify this chat/);
  }
  expect(() => adapter.sessionKey({ chat, tool: 'comms_read_inbox' })).toThrow(/identify this chat/);
  const key = adapter.sessionKey({ chat, tool });
  expect(() => adapter.sessionKey({ chat, tool })).toThrow(/identify this chat/);
  expect(adapter.sessionKey({ chat: proof(), tool })).toEqual(key);
});

it('isolates concurrent Cursor chats, routing and permissions across switches and MCP reconnects', async () => {
  const { client, other, peer, env, home: cwd, close } = await agentFixture();
  const connect = async () => {
    const app = new Client({ name: 'cursor', version: 'test' });
    await app.connect(new StdioClientTransport({ command: process.execPath, args: [cli, 'mcp', '--agent', 'cursor'], env, cwd }));
    return app;
  };
  let app: Client | undefined;
  const argsFor = (id: string, tool: string, args: object = {}) => {
    const input = JSON.stringify(event(id, tool, args));
    return JSON.parse(execFileSync(process.execPath, [hook], { env, cwd, input, encoding: 'utf8' })).updated_input;
  };
  const call = async (id: string, tool: string, args: object = {}, error = false) => {
    const result = await app!.callTool({ name: 'comms_' + tool, arguments: argsFor(id, tool, args) });
    expect(!!result.isError, JSON.stringify(result.content)).toBe(error);
    expect(JSON.stringify(result)).not.toContain('cc1_');
    return result.structuredContent as Record<string, unknown>;
  };
  const a = 'sign-in-chat';
  const b = 'workers-chat';
  try {
    app = await connect();
    const { tools } = await app.listTools();
    expect(tools).toHaveLength(13);
    expect(tools.map(t => t.name)).toEqual(expect.arrayContaining(['comms_task', 'comms_task_status', 'comms_cancel_task']));
    for (const tool of tools) expect('MCP:' + tool.name).toMatch(new RegExp(CURSOR_MATCHER));
    const forged = argsFor(b, 'whoami').chat;
    for (const args of [{}, { chat: 'bogus' }]) {
      expect((await app.callTool({ name: 'comms_whoami', arguments: args, _meta: { chat: forged } })).isError).toBe(true);
    }
    expect(await client.listSessions({ user: 'ann' })).toEqual([]);
    const [first, second] = await Promise.all([
      call(a, 'set_status', { summary: 'Fixing login redirects' }),
      call(b, 'set_status', { summary: 'Scaling deployment workers' }),
    ]);
    const one = first.session as Session;
    const two = second.session as Session;
    expect(one.id).not.toBe(two.id);
    expect((await call(a, 'whoami', { chat: forged })).session).toMatchObject({ id: one.id, agent: 'cursor' });
    await call(a, 'set_status', { summary: forged }, true);
    await client.setSessionPolicy(one.id, { receiveRequestsFrom: [] });
    const routed = await other.tell({ from: peer.id, person: 'ann', kind: 'question', body: 'Are login redirects fixed?' });
    expect(routed.tell.to?.id).toBe(one.id);
    const proposal = { from: peer.id, kind: 'review' as const, title: 'Check deployment',
      body: 'Review deployment changes', requestId: 'deployment_review' };
    await expect(other.createTask({ ...proposal, session: one.id })).rejects.toMatchObject({ status: 403 });
    expect((await other.createTask({ ...proposal, session: two.id })).task.status).toBe('proposed');
    expect((await call(b, 'whoami')).unread).toBe(0);
    const { message } = await other.send({ from: peer.id, kind: 'question', body: 'Did the deployment finish?', to: two.id });
    expect((await call(b, 'read_inbox')).messages).toMatchObject([{ id: message.id }]);
    expect((await call(a, 'whoami')).unread).toBe(1);
    await call(a, 'read_thread', { messageId: message.id }, true);
    await call(a, 'reply', { messageId: message.id, body: 'wrong conversation' }, true);
    const tell = (await call(b, 'tell', { person: 'jay', message: 'Deployment checked' })).tell as Tell;
    expect(tell.from.id).toBe(two.id);
    await call(a, 'tell_status', { tellId: tell.id }, true);
    const work = { person: 'jay', kind: 'review', title: 'Deployment review', body: 'Review the deployment worker.' };
    await call(b, 'task', { ...work, body: forged }, true);
    const { id: taskId } = (await call(b, 'task', work)).task as { id: string };
    await call(a, 'task_status', { taskId }, true);
    await call(a, 'cancel_task', { taskId }, true);
    await app.close();
    app = await connect();
    expect((await call(a, 'read_inbox', { unread: false })).messages).toMatchObject([{ id: routed.tell.messageId }]);
    expect((await call(b, 'tell_status', { tellId: tell.id })).tell).toMatchObject({ id: tell.id });
    expect((await call(b, 'task_status', { taskId })).task).toMatchObject({ id: taskId, status: 'proposed' });
    expect((await call(b, 'cancel_task', { taskId })).task).toMatchObject({ id: taskId, status: 'cancelled' });
    expect((await call(b, 'read_inbox', { unread: false })).messages).toMatchObject([{ id: message.id }]);
    expect((await client.getSessionPolicy(one.id)).overrides).toEqual({ receiveRequestsFrom: [] });
    expect(await client.listSessions({ user: 'ann' })).toHaveLength(2);
  } finally {
    await app?.close();
    await close();
  }
}, 20_000);
