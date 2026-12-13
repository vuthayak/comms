/**
 * Exercise the installed Codex binary when available. A private HOME, a
 * loopback-only Responses fixture, and no credentials keep this offline.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { runBridge } from '../src/adapters/codex/bridge.ts';
import { codexMcpConfig, installCodex, uninstallCodex } from '../src/adapters/codex/install.ts';
import { CodexConnection } from '../src/adapters/codex/rpc.ts';
import { agentFixture } from './agent-fixture.ts';

function supported(): boolean {
  if (process.platform === 'win32') return false;
  const home = mkdtempSync(join(tmpdir(), 'comms-version-'));
  try {
    const { stdout } = spawnSync('codex', ['--version'], {
      encoding: 'utf8', cwd: home, timeout: 4000, env: { PATH: process.env.PATH, HOME: home, CODEX_HOME: home },
    });
    return /codex-cli 0\.(?:17[7-9]|1[89]\d|[2-9]\d\d)\./.test(stdout ?? '');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const native = it.runIf(supported());

native('installs in a temporary home, survives Codex regrouping tables and preserves unrelated settings', async () => {
  const { env, home, close } = await agentFixture();
  const opts = { codexHome: env.CODEX_HOME, packageRoot: join(home, "tester's files") };
  const config = join(env.CODEX_HOME, 'config.toml');
  const read = () => readFileSync(config, 'utf8');
  const base = '# keep this comment\nmodel = "gpt-5.4"';
  try {
    mkdirSync(env.CODEX_HOME);
    mkdirSync(join(opts.packageRoot, 'dist', 'cli'), { recursive: true });
    writeFileSync(join(opts.packageRoot, 'dist', 'cli', 'main.js'), '');
    writeFileSync(config, base);
    await installCodex(opts);
    const first = read();
    expect(first).toContain('[[hooks.SessionStart]]');
    expect(first).toContain('[[hooks.SessionEnd]]');
    expect(first).not.toContain('approval_mode');
    expect(first).not.toContain(env.COMMS_TOKEN);
    expect(statSync(config).mode & 0o777).toBe(0o600);
    await installCodex(opts);
    expect(read()).toBe(first);
    await installCodex({ ...opts, hooks: false, allowTools: true });
    expect(read()).not.toContain('[[hooks.');
    expect(read()).toContain('default_tools_approval_mode = "approve"');
    await uninstallCodex(opts);
    expect(read()).toBe(base);

    await installCodex(opts);
    const result = spawnSync('codex', ['mcp', 'add', 'other', '--', 'node', 'other.js'], { env, cwd: home, timeout: 5000 });
    expect(result.status, result.stderr?.toString()).toBe(0);
    await uninstallCodex(opts);
    expect(read()).toContain('[mcp_servers.other]');
    expect(read()).toContain('other.js');
    expect(read()).not.toContain('comms managed');

    const foreign = '[mcp_servers.comms]\ncommand = "foreign"\n';
    writeFileSync(config, foreign);
    await expect(installCodex(opts)).rejects.toThrow('unchanged');
    expect(read()).toBe(foreign);
    const project = { ...opts, scope: 'project' as const, cwd: opts.packageRoot };
    await installCodex(project);
    expect(read()).toBe(foreign);
    const file = join(project.cwd, '.codex', 'config.toml');
    const edited = readFileSync(file, 'utf8').replace('timeout = 3', 'timeout = 45');
    writeFileSync(file, edited);
    await expect(uninstallCodex(project)).rejects.toThrow('edited');
    expect(readFileSync(file, 'utf8')).toBe(edited);
  } finally {
    await close();
  }
}, 20_000);

native('delivers idle and mid-turn messages to a real Codex thread, and reads notes over its stdio MCP', async () => {
  const { home, env, client, other, peer, close } = await agentFixture();
  const cwd = join(home, 'project');
  const socket = join(home, 'app.sock');
  const endpoint = new CodexConnection(socket);
  const owner = new CodexConnection(socket);
  const abort = new AbortController();
  const requests: { input: { type: string; output?: string }[]; res: ServerResponse }[] = [];
  const fakeModel = createServer(async (req, res) => {
    if (req.url !== '/v1/responses') { res.writeHead(404).end(); return; }
    let body = '';
    for await (const chunk of req) body += String(chunk);
    requests.push({ input: JSON.parse(body).input, res });
  });
  const complete = (index: number) => {
    const reply = requests[index]!.res;
    reply.writeHead(200, { 'Content-Type': 'text/event-stream' });
    reply.end('data: ' + JSON.stringify({ type: 'response.completed', response: { id: 'resp_' + index, status: 'completed', output: [] } }) + '\n\n');
  };
  await new Promise<void>((resolve) => fakeModel.listen(0, '127.0.0.1', resolve));
  const { port } = fakeModel.address() as AddressInfo;
  mkdirSync(cwd);
  mkdirSync(env.CODEX_HOME);
  const config = codexMcpConfig(fileURLToPath(new URL('../src/cli/main.ts', import.meta.url)));
  writeFileSync(join(env.CODEX_HOME, 'config.toml'), [
    'model_provider = "offline"', 'model = "gpt-5.4"', 'check_for_update_on_startup = false',
    '[model_providers.offline]', 'name = "Offline"', 'base_url = "http://127.0.0.1:' + port + '/v1"', 'wire_api = "responses"',
    '[features]', 'plugins = false', 'shell_snapshot = false', '[analytics]', 'enabled = false',
    '[projects.' + JSON.stringify(cwd) + ']', 'trust_level = "trusted"',
  ].join('\n'));
  const child = spawn('codex', [
    'app-server', '--listen', 'unix://' + socket,
    ...Object.entries(config).flatMap(([k, v]) => ['-c', 'mcp_servers.comms.' + k + '=' + JSON.stringify(v)]),
  ], { cwd, env, stdio: ['ignore', 'ignore', 'pipe'] });
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  let diagnostics = '';
  child.stderr.on('data', (bytes: Buffer) => { diagnostics += bytes.toString().slice(0, 600); });
  const logs: string[] = [];
  let bridge: Promise<void> | undefined;
  try {
    await vi.waitFor(() => expect(existsSync(socket), diagnostics).toBe(true), { timeout: 5000 });
    const { thread } = await owner.request<{ thread: { id: string } }>('thread/start', {
      cwd, model: 'gpt-5.4', modelProvider: 'offline', sandbox: 'read-only', approvalPolicy: 'never',
    });
    const threadId = thread.id;
    bridge = runBridge({ client, connection: endpoint, signal: abort.signal, log: (line) => logs.push(line) });
    await vi.waitFor(() => expect(logs.join(' ')).toContain('Live delivery'), { timeout: 4500 });
    const [session] = await client.listSessions({ user: 'ann' });
    const to = session!.id;
    const note = await other.send({ from: peer.id, to, body: 'passive note' });
    await other.send({ from: peer.id, to, kind: 'question', body: 'first direct question' });
    await vi.waitFor(() => expect(requests).toHaveLength(1), { timeout: 5000 });
    expect(requests[0]!.input).toContainEqual(expect.objectContaining({
      type: 'function_call_output', output: expect.stringContaining('first direct question'),
    }));
    expect(JSON.stringify(requests[0]!.input)).not.toContain('passive note');
    await vi.waitFor(async () => expect((await client.inbox(to)).messages.map((m) => m.id)).toEqual([note.message.id]), { timeout: 3000 });
    const inFlight = await endpoint.request<{ data: { id: string }[] }>('thread/turns/list', { threadId, limit: 1 });
    expect(inFlight.data[0]?.id).toBeTruthy();
    const rpc = vi.spyOn(endpoint, 'request');
    await other.send({ from: peer.id, to, kind: 'request', body: 'second direct request' });
    await vi.waitFor(() => {
      const index = rpc.mock.calls.findIndex(([method]) => method === 'turn/start');
      expect(rpc.mock.settledResults[index]?.type).toBe('fulfilled');
    }, { timeout: 3000 });
    complete(0);
    await vi.waitFor(() => expect(requests).toHaveLength(2), { timeout: 5000 });
    expect(requests[1]!.input).toContainEqual(expect.objectContaining({
      type: 'function_call_output', output: expect.stringContaining('second direct request'),
    }));
    const continued = await endpoint.request<{ data: { id: string }[] }>('thread/turns/list', { threadId, limit: 1 });
    expect(continued.data[0]?.id).toBe(inFlight.data[0]?.id);
    await vi.waitFor(async () => expect((await client.inbox(to)).messages.map((m) => m.id)).toEqual([note.message.id]), { timeout: 3000 });
    complete(1);
    const result = await owner.request<{ content: { text: string }[]; isError?: boolean }>('mcpServer/tool/call', {
      threadId, server: 'comms', tool: 'read_inbox', arguments: {},
    });
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    expect(JSON.stringify(result)).toContain('passive note');
    expect((await client.inbox(to)).messages).toEqual([]);
    expect((await client.listSessions({ user: 'ann' }))).toHaveLength(1);
    abort.abort();
    await bridge;
    expect((await client.getSession(to)).status).toBe('offline');
  } finally {
    abort.abort();
    owner.close();
    endpoint.close();
    await bridge?.catch(() => {});
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 2000);
    await exited;
    clearTimeout(timer);
    fakeModel.closeAllConnections();
    fakeModel.close();
    await close();
  }
}, 20_000);
