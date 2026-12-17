import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { CHAT_SERVER } from '../src/adapter.ts';
import type { Session } from '../src/protocol.ts';
import { agentFixture } from './agent-fixture.ts';

let fixture: Awaited<ReturnType<typeof agentFixture>>;
let app: Client;

beforeEach(async () => { fixture = await agentFixture({ shareWork: true }); });
afterEach(async () => {
  await app?.close();
  await fixture.close();
});

// A shared Chat transport, including an app restart, with no personal app settings.
async function connect(name = 'Claude Desktop', extraEnv: Record<string, string> = {}) {
  app = new Client({ name, version: 'test' });
  await app.connect(new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../src/cli/main.ts', import.meta.url)), 'mcp', '--agent', 'claude-desktop'],
    env: { ...fixture.env, ...extraEnv }, cwd: fixture.home,
  }));
}

async function call(name: string, args: Record<string, unknown> = {}) {
  const result = await app.callTool({ name, arguments: args });
  expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
  return result.structuredContent as Record<string, unknown>;
}

it('keeps two chats separate on one connection and restores only the requested inbox after reconnect', async () => {
  const { client, other, peer } = fixture;
  await connect();
  expect(app.getServerVersion()?.name).toBe(CHAT_SERVER);
  const { tools } = await app.listTools();
  expect(tools).toHaveLength(14);
  expect(tools.map(t => t.name)).toEqual(expect.arrayContaining(['task', 'task_status', 'cancel_task']));
  for (const tool of tools) {
    if (tool.name !== 'open_chat') expect(tool.inputSchema.required, tool.name).toContain('chat');
  }
  expect(await client.listSessions({ user: 'ann' })).toEqual([]);
  const open = async () => await call('open_chat') as { chat: string; session: Session };
  const a = await open();
  const b = await open();
  expect(a.chat).not.toBe(b.chat);
  expect(a.session.id).not.toBe(b.session.id);
  expect(a.session).toMatchObject({ agent: 'claude-desktop', repo: null, dir: null, work: null, branch: null });
  expect(JSON.stringify(a)).not.toContain(fixture.env.COMMS_TOKEN);
  await client.setSessionPolicy(a.session.id, { receiveFrom: [] });
  await expect(other.send({ from: peer.id, to: a.session.id, body: 'blocked' })).rejects.toMatchObject({ status: 403 });
  const mail = await other.send({ from: peer.id, to: b.session.id, body: 'second chat only' });
  expect((await call('read_inbox', { chat: a.chat })).messages).toEqual([]);
  const seen = await call('list_sessions', { chat: a.chat });
  expect(seen.self).toBe(a.session.id);
  expect(JSON.stringify(seen)).not.toContain(a.chat);
  expect(JSON.stringify(seen)).not.toContain(b.chat);
  for (const [name, args] of [
    ['set_status', { summary: 'Here is my handle ' + a.chat }],
    ['send_message', { to: peer.id, body: b.chat }],
    ['read_thread', { messageId: mail.message.id }],
    ['reply', { messageId: mail.message.id, body: 'wrong chat' }],
    ['find_sessions', { q: a.chat }],
    ['tell', { person: 'jay', message: b.chat }],
    ['tell', { person: b.chat, message: 'hello' }],
    ['task', { person: 'jay', kind: 'tests', title: 'Cover edge cases', body: b.chat }],
  ] as const) {
    const result = await app.callTool({ name, arguments: { chat: a.chat, ...args } });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain(a.chat);
  }
  expect((await other.inbox(peer.id)).messages).toHaveLength(0);
  await call('set_status', { chat: a.chat, summary: 'Reviewing' });
  expect((await client.getSession(a.session.id)).summary).toBe('Reviewing');
  expect((await client.getSession(b.session.id)).summary).toBeNull();
  await app.close();
  await connect();
  // No current or most recently used chat can be implicitly selected.
  for (const chat of [undefined, b.session.id, a.chat.split('.')[0] + '.' + b.chat.split('.')[1]]) {
    const result = await app.callTool({ name: 'read_inbox', arguments: { chat }, _meta: { chat: b.chat } });
    expect(result.isError).toBe(true);
  }
  expect((await call('whoami', { chat: b.chat })).session).toMatchObject({ id: b.session.id });
  expect((await call('read_inbox', { chat: b.chat })).messages).toMatchObject([{ id: mail.message.id }]);
  await call('reply', { chat: b.chat, messageId: mail.message.id, body: 'Received' });
  const reply = (await other.inbox(peer.id)).messages[0]!;
  expect(reply.from.id).toBe(b.session.id);
  expect(JSON.stringify(reply)).not.toContain(b.chat);
  expect(await client.listSessions({ user: 'ann' })).toHaveLength(2);
  await app.close();
  await connect('Claude Desktop', { COMMS_TOKEN: 'different-login' });
  const changed = await app.callTool({ name: 'whoami', arguments: { chat: b.chat } });
  expect(changed.isError).toBe(true);
  expect(JSON.stringify(changed.content)).toContain('invalid chat handle');
});

it('exposes no duplicate tools or extra mailboxes when the Code tab also imports the Chat server', async () => {
  await connect('claude-code');
  expect((await app.listTools()).tools).toEqual([]);
  expect(await fixture.client.listSessions({ user: 'ann' })).toEqual([]);
});

it('proposes a direct request without sending instructions to the agent or sharing the receipt with another chat', async () => {
  await connect();
  const { chat, session } = await call('open_chat') as { chat: string; session: Session };
  const otherChat = (await call('open_chat')).chat;
  const target = await fixture.other.registerSession({ key: 'orders', agent: 'codex' });
  const args = { chat, to: target.id, kind: 'request', body: 'Update the orders handler.', idempotencyKey: 'orders_change' };
  const { task } = await call('send_message', args) as { task: { id: string } };
  expect(task).toMatchObject({ from: { id: session.id }, kind: 'patch', status: 'proposed', result: null });
  expect(await call('send_message', args)).toMatchObject({ task: { id: task.id }, replay: true });
  expect((await fixture.other.inbox(target.id)).messages).toEqual([]);
  for (const name of ['task_status', 'cancel_task']) {
    const result = await app.callTool({ name, arguments: { chat: otherChat, taskId: task.id } });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain(args.body);
  }
  expect((await call('task_status', { chat, taskId: task.id })).task).toMatchObject({ status: 'proposed' });
});
