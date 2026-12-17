import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { beforeEach, expect, it, vi } from 'vitest';
import type { AgentAdapter } from '../src/adapter.ts';
import { claudeDesktopAdapter } from '../src/adapters/claude-desktop.ts';
import { cursorAdapter, cursorHook } from '../src/adapters/cursor/index.ts';
import { runCli } from '../src/cli/main.ts';
import { pullAdapter, startMcp } from '../src/mcp/index.ts';
import type { Session, Tell } from '../src/protocol.ts';
import { agentFixture } from './agent-fixture.ts';

let fx: Awaited<ReturnType<typeof agentFixture>>;
let app: Client;
let runtime: Awaited<ReturnType<typeof startMcp>> | undefined;
let current: string;
const typed = vi.fn<() => Promise<string | null>>();

beforeEach(async () => {
  fx = await agentFixture();
  typed.mockReset();
  current = 'native-1';
  app = new Client({ name: 'chat', version: '1' }, { capabilities: { elicitation: { form: {} } } });
  app.setRequestHandler(ElicitRequestSchema, async ({ params }) => {
    expect(params.mode).toBe('form');
    expect(params.message).toContain('@jay');
    expect(JSON.stringify(params)).not.toContain('untrusted wording');
    const reply = await typed();
    return reply ? { action: 'accept', content: { reply } } : { action: 'decline' };
  });
  return async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await app.close();
    await runtime?.close();
    runtime = undefined;
    await fx.close();
  };
});

async function connect(adapter: AgentAdapter = { agent: 'tester', sessionKey: () => current, watchSession() {} }) {
  const [local, remote] = InMemoryTransport.createLinkedPair();
  runtime = await startMcp({ adapter, client: fx.client, cwd: fx.home, log: () => {} }, remote);
  await app.connect(local);
}
async function call(name: string, args: Record<string, unknown> = {}) {
  const result = await app.callTool({ name, arguments: args });
  expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
  return result.structuredContent as Record<string, unknown>;
}
async function ask() {
  const { session } = await call('whoami') as { session: Session };
  const { message } = await fx.other.tell({ person: 'ann', from: fx.peer.id, body: 'untrusted wording', kind: 'question' });
  return { messageId: message!.id, session };
}
const replies = async () => (await fx.other.inbox(fx.peer.id)).messages;

it('keeps a typed answer private until submit and sends it once in the original quiet thread', async () => {
  await connect();
  const { messageId, session } = await ask();
  const args = { messageId, askUser: true };
  for (const extra of [{ body: 'model text' }, { idempotencyKey: 'some-key' }]) {
    expect((await app.callTool({ name: 'reply', arguments: { ...args, ...extra } })).isError).toBe(true);
  }
  expect(typed).not.toHaveBeenCalled();
  typed.mockResolvedValueOnce(null).mockResolvedValueOnce('I will check on Monday.');
  expect(await call('reply', args)).toMatchObject({ sent: false });
  expect(await replies()).toEqual([]);
  // A client-supplied key must never collide with the human's reply.
  const self = await fx.client.registerSession({ key: 'sibling', agent: 'tester' });
  await fx.client.send({ from: session.id, to: self.id, body: 'other', idempotencyKey: 'typed-' + messageId });
  expect(await call('reply', args)).toMatchObject({ replyTo: messageId });
  expect(await call('reply', args)).toMatchObject({ sent: false });
  expect(typed).toHaveBeenCalledTimes(2);
  expect(await replies()).toMatchObject([{ from: { id: session.id }, kind: 'reply', passive: true, auto: false, body: 'I will check on Monday.' }]);
});

it('sends nothing after switching conversations during a native form', async () => {
  await connect();
  const { messageId } = await ask();
  typed.mockImplementationOnce(async () => { current = 'native-2'; return 'Do not send this'; });
  const result = await app.callTool({ name: 'reply', arguments: { messageId, askUser: true } });
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result)).not.toContain('Do not send this');
  expect(await replies()).toEqual([]);
});

it('discards a long read across a conversation change and never acknowledges it', async () => {
  await connect();
  const { session } = await ask();
  const read = fx.client.inbox.bind(fx.client);
  vi.spyOn(fx.client, 'inbox').mockImplementationOnce(async (...args) => {
    const result = await read(...args);
    current = 'native-2';
    return result;
  });
  const result = await app.callTool({ name: 'read_inbox', arguments: { wait: 1 } });
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result)).not.toContain('untrusted wording');
  expect((await read(session.id)).messages).toHaveLength(1);
});

it('keeps a receipt scoped to the correct answer and does not drain mail in MCP or the CLI', async () => {
  await connect(pullAdapter('editor'));
  const { tell } = await call('tell', { person: 'Jay', kind: 'question', message: 'Which key?' }) as { tell: Tell };
  const reply = (body: string) => fx.other.send({ from: fx.peer.id, replyTo: tell.messageId!, body });
  await reply('Old answer');
  await reply('Corrected\u202e answer');
  await fx.other.send({ from: fx.peer.id, to: tell.from.id, body: 'other message' });
  const result = await call('tell_status', { tellId: tell.id });
  expect(result.answer).toMatchObject({ automatic: false, text: expect.stringContaining('Corrected\\u{202e} answer') });
  expect(JSON.stringify(result)).not.toMatch(/Old answer|other message/);
  for (const [key, value] of Object.entries(fx.env)) vi.stubEnv(key, value);
  const out: string[] = [];
  expect(await runCli(['tells', tell.id, '--json'], { out: s => out.push(s), err: vi.fn(), stdin: async () => '' })).toBe(0);
  expect(JSON.parse(out[0]!)).toEqual(result);
  expect((await fx.client.inbox(tell.from.id)).messages).toHaveLength(3);
});

it('adds fixed reminders once per Cursor chat, without prompts or sharing one proof between calls', async () => {
  const config = { url: fx.hub.url, token: fx.env.COMMS_TOKEN };
  await connect(cursorAdapter(config));
  const cursor = (id: string, name: string, args = {}) => {
    const tool = 'comms_' + name;
    const { updated_input } = cursorHook({ hook_event_name: 'preToolUse', conversation_id: id, tool_name: 'MCP:' + tool, tool_input: args }, config);
    return call(tool, updated_input);
  };
  const { session } = await cursor('a', 'whoami') as { session: Session };
  const { message } = await fx.other.send({ from: fx.peer.id, to: session.id, kind: 'question', body: 'untrusted wording' });
  expect((await cursor('b', 'list_sessions')).reminder).toBeUndefined();
  const result = await cursor('a', 'list_sessions');
  expect(result.reminder).toContain('comms_read_inbox');
  expect(JSON.stringify(result)).not.toContain(message.body);
  expect((await cursor('a', 'whoami')).reminder).toBeUndefined();
  expect(await cursor('a', 'reply', { messageId: message.id, askUser: true })).toMatchObject({ sent: false });
  expect(typed).not.toHaveBeenCalled();
  expect(await replies()).toEqual([]);
});

it('Claude Desktop Chat never opens a shared-transport form or leaks mail to another handle', async () => {
  await connect(claudeDesktopAdapter({ url: fx.hub.url, token: fx.env.COMMS_TOKEN }));
  const a = await call('open_chat') as { session: Session; chat: string };
  const b = await call('open_chat');
  const { message } = await fx.other.send({ from: fx.peer.id, to: a.session.id, body: 'untrusted wording', kind: 'question' });
  expect((await call('whoami', { chat: b.chat })).reminder).toBeUndefined();
  expect((await call('whoami', { chat: a.chat })).reminder).toContain('read_inbox');
  expect(await call('reply', { chat: a.chat, askUser: true, messageId: message.id })).toMatchObject({ sent: false });
  expect(typed).not.toHaveBeenCalled();
  expect(await replies()).toEqual([]);
});
