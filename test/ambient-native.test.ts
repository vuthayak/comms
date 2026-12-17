/**
 * Opt-in after build. A real Codex client asks a live Claude Code session
 * by name, and retrieves an automatic reply from its own thread. No logins,
 * real model requests, network hub or user config.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { findClaude } from '../src/adapters/claude/executable.ts';
import { installClaude } from '../src/adapters/claude/install.ts';
import { codexMcpConfig } from '../src/adapters/codex/install.ts';
import { CodexConnection } from '../src/adapters/codex/rpc.ts';
import { onPath, bundledCodex } from '../src/adapters/executables.ts';
import { HubClient } from '../src/client.ts';
import { agentFixture } from './agent-fixture.ts';
import { modelReply } from './model-fixture.ts';

const project = resolve(import.meta.dirname, '..');
const cli = join(project, 'dist/cli/main.js');
const run = process.env.COMMS_TEST_REAL_CLAUDE === '1' && process.platform !== 'win32' && existsSync(cli);
const seed = 'The orders API uses cursor v27.';
const question = 'What version of cursor pagination does orders use?';
const decision = 'Should we ship orders cursor pagination today?';

async function provider() {
  const copies: { tools: string[]; hasSeed: boolean }[] = [];
  const server = createServer(async (req, res) => {
    if (!req.url?.startsWith('/v1/messages')) return void res.writeHead(404).end();
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw), input = JSON.stringify(body.messages ?? []);
    const fork = input.includes('BEGIN comms-question-') && (input.includes(question) || input.includes(decision));
    if (fork) copies.push({ tools: (body.tools ?? []).map((t: { name: string }) => t.name), hasSeed: input.includes(seed) });
    const text = !fork ? 'Understood.' : input.includes(decision) ? 'DECLINE: ask Adam' : 'Orders uses cursor v27.';
    modelReply(res, 'claude', body.stream, text);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { url: 'http://127.0.0.1:' + (server.address() as AddressInfo).port, copies,
    close() { server.close(); server.closeAllConnections(); } };
}

async function stop(child?: ChildProcess) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill();
  const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
  await exited;
  clearTimeout(timer);
}

for (const desktop of [false, true]) {
  const codex = run && (desktop ? bundledCodex() : onPath('codex'));
  const claude = run && findClaude(desktop ? { env: { PATH: '' } } : { env: { PATH: process.env.PATH }, desktopRoot: null });
  it.runIf(claude && codex)('routes from native Codex to a live Claude Code copy and back · ' + (desktop ? 'desktop engines' : 'terminal'), async () => {
    if (!codex || !claude) throw new Error('Missing native engine.');
    const fx = await agentFixture();
    const api = await provider();
    const socket = join(fx.home, 'pair.sock');
    const rpc = new CodexConnection(socket);
    let sender: ChildProcess | undefined, receiver: ChildProcess | undefined;
    try {
      const admin = new HubClient({ url: fx.hub.url, token: fx.hub.adminToken });
      const { token } = await admin.adminCreateUser({ name: 'adam' });
      const adam = new HubClient({ url: fx.hub.url, token });
      const other = await adam.registerSession({ key: 'infra', agent: 'tester', summary: 'Deployment logs' });
      const home = join(fx.home, 'adam'), cwd = join(fx.home, 'orders');
      for (const dir of [home, cwd, fx.env.CODEX_HOME]) mkdirSync(dir);
      const env = { HOME: home, PATH: '/usr/bin:/bin', COMMS_HOME: join(home, '.comms'), COMMS_URL: fx.hub.url,
        COMMS_TOKEN: token, COMMS_CLAUDE_BIN: claude.path, ANTHROPIC_BASE_URL: api.url, ANTHROPIC_API_KEY: 'sk-ant-local-test',
        DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1',
        HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1' };
      await installClaude({ packageRoot: project, env, node: process.execPath, locateClaude: () => claude });
      receiver = spawn(claude.path, ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json',
        '--verbose', '--model', 'claude-sonnet-4-5'], { cwd, env });
      let transcript = '';
      receiver.stdout!.on('data', chunk => { transcript += chunk; });
      receiver.stderr!.resume();
      receiver.stdin!.on('error', () => {});
      receiver.stdin!.write(JSON.stringify({ type: 'user', message: { role: 'user', content: seed } }) + '\n');
      await vi.waitFor(() => expect(transcript).toContain('"type":"result"'), { timeout: 15000 });
      // The client can finish a fast fixture turn before its asynchronous
      // MCP initialization reaches the hub. Wait for real registration.
      const target = await vi.waitFor(async () => {
        const active = (await adam.listSessions({ user: 'adam' })).find(s => s.agent === 'claude-code');
        expect(active?.status).toBe('online');
        return active!;
      }, { timeout: 10_000 });
      await adam.updateSession(target.id, { summary: 'Orders API cursor pagination' });
      await adam.setSessionPolicy(target.id, { autoAnswer: { enabled: true, from: ['ann'], routed: true } });
      writeFileSync(join(fx.env.CODEX_HOME, 'config.toml'), [
        'model_provider="offline"', 'model="gpt-5.4"', 'check_for_update_on_startup=false',
        '[model_providers.offline]', 'name="Offline"', 'base_url="http://127.0.0.1:1/v1"', 'wire_api="responses"',
        '[features]', 'plugins=false', 'shell_snapshot=false', '[analytics]', 'enabled=false', '[mcp_servers.comms]',
        ...Object.entries(codexMcpConfig(cli)).map(([key, value]) => key + '=' + JSON.stringify(value)),
      ].join('\n'));
      sender = spawn(codex, ['app-server', '--listen', 'unix://' + socket], { cwd, env: fx.env, stdio: 'ignore' });
      await vi.waitFor(() => expect(existsSync(socket)).toBe(true), { timeout: 5000 });
      const { thread } = await rpc.request<{ thread: { id: string } }>('thread/start', { cwd, sandbox: 'read-only', approvalPolicy: 'never' });
      const call = async (tool: string, args: object) => {
        const reply = await rpc.request<{ isError?: boolean; structuredContent: Record<string, unknown> }>('mcpServer/tool/call',
          { threadId: thread.id, server: 'comms', tool, arguments: args });
        expect(reply.isError).not.toBe(true);
        return reply.structuredContent;
      };
      const { tell } = await call('tell', { person: 'Adam', kind: 'question', message: question }) as { tell: { id: string; from: { id: string }; to: { id: string } } };
      expect(tell.to.id).toBe(target.id);
      await vi.waitFor(async () => expect((await fx.client.inbox(tell.from.id)).messages).toMatchObject([
        { from: { id: target.id }, passive: true, auto: true, body: expect.stringContaining('Orders uses cursor v27.') },
      ]), { timeout: 15000 });
      expect(await call('tell_status', { tellId: tell.id })).toMatchObject({
        answer: { automatic: true, text: expect.stringContaining('Orders uses cursor v27.') },
      });
      expect(api.copies).toEqual([{ hasSeed: true, tools: [] }]);
      expect(transcript).not.toContain(question);
      expect(transcript).not.toContain('Orders uses cursor v27.');
      expect((await adam.inbox(other.id)).messages).toEqual([]);
      await vi.waitFor(async () => expect((await adam.inbox(target.id)).messages).toEqual([]));
      // A decision remains with the human. A second model turn belongs
      // only to a fresh copy. The original conversation is still idle.
      const next = await call('tell', { person: 'Adam', kind: 'question', message: decision });
      expect(next.tell).toMatchObject({ to: { id: target.id } });
      await vi.waitFor(async () => expect((await adam.attention(target.id)).returnedSeq).toBeGreaterThan(0), { timeout: 15000 });
      expect(api.copies).toHaveLength(2);
      expect((await adam.inbox(target.id)).messages).toMatchObject([{ body: decision, readAt: null }]);
      expect((await fx.client.inbox(tell.from.id)).messages).toHaveLength(1);
      expect(transcript).not.toContain(decision);
      // An explicit decision cannot even reach the model, regardless of policy.
      const explicit = await call('tell', { person: 'Adam', kind: 'decision', message: decision });
      const receipt = explicit.tell as { id: string; messageId: string };
      const pending = (await adam.inbox(target.id)).messages.find(m => m.id === receipt.messageId);
      expect(pending).toMatchObject({ kind: 'decision', autoAnswer: false, readAt: null });
      expect((await adam.autoAnswerCheck(target.id, receipt.messageId)).allowed).toBe(false);
      await expect(adam.send({ from: target.id, replyTo: receipt.messageId, body: 'Ship it' })).rejects.toMatchObject({ code: 'forbidden' });
      expect(await call('tell_status', { tellId: receipt.id })).not.toHaveProperty('answer');
      const owner = new HubClient({ url: fx.hub.url, token: (await adam.claimOwnerKey()).ownerKey });
      await owner.answerDecision(receipt.messageId, 'Wait until after launch.');
      expect(await call('tell_status', { tellId: receipt.id })).toMatchObject({
        answer: { decisionAnswer: true, automatic: false, text: expect.stringContaining('Wait until after launch.') },
      });
      // Declining a time-limited decision must not look like a choice to Codex.
      const timed = await call('tell', { person: 'Adam', kind: 'decision', message: decision, decisionTtlSeconds: 1800 });
      const request = timed.tell as { id: string; messageId: string; decisionExpiresAt: string };
      expect(await owner.ownerDecision(request.messageId)).toMatchObject({
        decisionStatus: 'pending', decisionExpiresAt: request.decisionExpiresAt,
      });
      const { message: decline } = await owner.declineDecision(request.messageId);
      expect(decline).toMatchObject({ decisionDeclined: true, passive: true, replyTo: request.messageId });
      const status = await call('tell_status', { tellId: request.id });
      expect(status.tell).toMatchObject({ decisionStatus: 'declined', to: { id: target.id } });
      expect(status).not.toHaveProperty('answer');
      const history = await call('read_thread', { messageId: request.messageId });
      expect(history.messages).toMatchObject([{ decisionStatus: 'declined' }, { decisionDeclined: true, id: decline.id }]);
      expect(api.copies).toHaveLength(2);
      expect((transcript.match(/"type":"result"/g) ?? []).length).toBe(1);
    } finally {
      rpc.close();
      await Promise.all([stop(sender), stop(receiver)]);
      api.close();
      await fx.close();
    }
  }, 50_000);
}
