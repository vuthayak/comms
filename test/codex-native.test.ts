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
import { bundledCodex, onPath } from '../src/adapters/executables.ts';
import { runCodexHook } from '../src/adapters/codex/hooks.ts';
import { runBridge } from '../src/adapters/codex/bridge.ts';
import { codexMcpConfig, installCodex, uninstallCodex } from '../src/adapters/codex/install.ts';
import { codexLaunchSettings } from '../src/adapters/codex/launch.ts';
import { CodexConnection } from '../src/adapters/codex/rpc.ts';
import { agentFixture } from './agent-fixture.ts';

function supported(binary = 'codex'): boolean {
  if (process.platform === 'win32') return false;
  const home = mkdtempSync(join(tmpdir(), 'comms-version-'));
  try {
    const { stdout } = spawnSync(binary, ['--version'], {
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
    for (const event of ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'SessionEnd']) {
      const section = first.split('[[hooks.' + event + '.hooks]]')[1]?.split('# <<< comms managed')[0];
      expect(section).toContain('hook codex ' + event);
      if (event === 'SessionEnd') {
        expect(section).not.toContain('async');
        expect(section).toContain('timeout = 1');
      } else {
        expect(section).toContain('async = true');
      }
    }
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
  vi.stubEnv('COMMS_HOME', env.COMMS_HOME);
  vi.stubEnv('COMMS_CONFIG', undefined);
  vi.stubEnv('COMMS_AUTO_ANSWER', undefined);
  const cwd = join(home, 'project');
  const socket = join(home, 'app.sock');
  const endpoint = new CodexConnection(socket);
  // An experimental host can register dynamic tools in addition to MCP.
  const parentRequest = vi.fn(() => false);
  const owner = new CodexConnection(socket, { completed() {}, denyRequest: parentRequest, disconnected() {} });
  const abort = new AbortController();
  type Tool = { type: string; name?: string; tools?: { name: string }[] };
  const requests: { input: { type: string; output?: string }[]; tools: Tool[]; res: ServerResponse }[] = [];
  const fakeModel = createServer(async (req, res) => {
    if (req.url !== '/v1/responses') { res.writeHead(404).end(); return; }
    let body = '';
    for await (const chunk of req) body += String(chunk);
    const { input, tools } = JSON.parse(body);
    requests.push({ input, tools, res });
  });
  const complete = (index: number, text?: string) => {
    const reply = requests[index]!.res;
    reply.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const item = { type: 'message', id: 'msg_' + index, role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text }] };
    const send = (event: object) => reply.write('data: ' + JSON.stringify(event) + '\n\n');
    if (text) {
      send({ type: 'response.output_item.added', item: { ...item, content: [] } });
      send({ type: 'response.output_text.delta', delta: text });
      send({ type: 'response.output_item.done', item });
    }
    send({ type: 'response.completed', response: { id: 'resp_' + index, status: 'completed', output: text ? [item] : [] } });
    reply.end();
  };
  await new Promise<void>((resolve) => fakeModel.listen(0, '127.0.0.1', resolve));
  const { port } = fakeModel.address() as AddressInfo;
  mkdirSync(cwd);
  mkdirSync(env.CODEX_HOME);
  const settings = codexLaunchSettings(fileURLToPath(new URL('../src/cli/main.ts', import.meta.url)),
    { url: env.COMMS_URL, token: env.COMMS_TOKEN });
  writeFileSync(join(env.CODEX_HOME, 'config.toml'), [
    'model_provider = "unused"', 'model = "gpt-5.3-codex"', 'check_for_update_on_startup = false',
    '[model_providers.unused]', 'name = "Unused"', 'base_url = "http://127.0.0.1:' + port + '/unused"', 'wire_api = "responses"',
    '[model_providers.offline]', 'name = "Offline"', 'base_url = "http://127.0.0.1:' + port + '/v1"', 'wire_api = "responses"',
    '[features]', 'plugins = false', 'shell_snapshot = false', '[analytics]', 'enabled = false',
    '[projects.' + JSON.stringify(cwd) + ']', 'trust_level = "trusted"',
  ].join('\n'));
  const child = spawn('codex', ['app-server', '--listen', 'unix://' + socket, ...settings.overrides], {
    cwd, env: { ...env, ...settings.env }, stdio: ['ignore', 'ignore', 'pipe'],
  });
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
    await other.send({ from: peer.id, to, kind: 'question', body: 'second direct question' });
    await vi.waitFor(() => {
      const index = rpc.mock.calls.findIndex(([method]) => method === 'turn/start');
      expect(rpc.mock.settledResults[index]?.type).toBe('fulfilled');
    }, { timeout: 3000 });
    complete(0);
    await vi.waitFor(() => expect(requests).toHaveLength(2), { timeout: 5000 });
    expect(requests[1]!.input).toContainEqual(expect.objectContaining({
      type: 'function_call_output', output: expect.stringContaining('second direct question'),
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
    await client.setPolicy({ receiveFrom: '*', receiveRequestsFrom: '*', autoAnswer: { enabled: true, from: ['jay'] } });
    const ask = (body: string) => other.send({ from: peer.id, to, kind: 'question', body });
    const question = await ask('copy-only question');
    await vi.waitFor(() => expect(requests, logs.join(' ')).toHaveLength(3), { timeout: 5000 });
    // Exercise the bridge's discovery filter while the question is still
    // in flight, even when the turn is faster than a background poll.
    const loaded = await endpoint.loaded();
    expect(loaded).toContain(threadId);
    for (const id of loaded) {
      if (id !== threadId) expect(await endpoint.thread(id)).toBeNull();
    }
    const forkInput = JSON.stringify(requests[2]!.input);
    expect(forkInput).toContain('first direct question');
    expect(forkInput).toContain('copy-only question');
    const checkTools = (tools: Tool[]) => {
      // Some versions still advertise Plan's user-input tool in Default mode.
      for (const tool of tools) {
        expect(tool).toMatchObject({ type: 'namespace', name: 'message_user' });
        expect(tool.tools?.map(t => t.name)).toEqual(['request_user_input']);
      }
    };
    checkTools(requests[2]!.tools);
    complete(2, 'an answer from the copy');
    await vi.waitFor(async () => expect((await other.inbox(peer.id)).messages, logs.join(' ')).toContainEqual(expect.objectContaining({
      auto: true, replyTo: question.message.id, body: expect.stringContaining('an answer from the copy'),
    })), { timeout: 4000 });
    await vi.waitFor(async () => expect((await client.inbox(to)).messages).toEqual([]));
    const declined = await ask('another private question');
    await vi.waitFor(() => expect(requests, logs.join(' ')).toHaveLength(4), { timeout: 5000 });
    checkTools(requests[3]!.tools);
    complete(3, 'DECLINE: I need a decision');
    await vi.waitFor(() => expect(logs.join(' ')).toContain('declined'), { timeout: 3000 });
    expect((await client.inbox(to)).messages.map((m) => m.id)).toEqual([declined.message.id]);
    expect((await client.listSessions({ user: 'ann' }))).toHaveLength(1);
    const history = JSON.stringify(await owner.request('thread/turns/list', { threadId, itemsView: 'full' }));
    expect(history).not.toContain('copy-only question');
    expect(history).not.toContain('another private question');
    expect(history).not.toContain('an answer from the copy');
    // A host can supply its own functions independently of MCP. Older Codex
    // versions keep their schemas on fork. A call must stop the answer and
    // never reach the host that owns the source thread.
    const host = await owner.request<{ thread: { id: string } }>('thread/start', {
      cwd, model: 'gpt-5.4', modelProvider: 'offline', sandbox: 'read-only', approvalPolicy: 'never',
      dynamicTools: [{ type: 'function', name: 'fixture_host_only', description: 'Inert host fixture',
        deferLoading: false, inputSchema: { type: 'object', properties: {} } }],
    });
    await owner.request('turn/start', {
      threadId: host.thread.id, input: [{ type: 'text', text: 'Seed host thread', text_elements: [] }],
    });
    await vi.waitFor(() => expect(requests).toHaveLength(5), { timeout: 5000 });
    expect(JSON.stringify(requests[4]!.tools)).toContain('fixture_host_only');
    complete(4, 'Host thread ready.');
    await vi.waitFor(async () => expect((await owner.thread(host.thread.id))?.status.type).toBe('idle'));
    const second = async () => (await client.listSessions({ user: 'ann' })).find(s => s.id !== to);
    await vi.waitFor(async () => expect(await second()).toBeDefined(), { timeout: 5000 });
    const id = (await second())!.id;
    parentRequest.mockClear();
    const attempted = await other.send({ from: peer.id, to: id, kind: 'question', body: 'Test host isolation' });
    await vi.waitFor(() => expect(requests, logs.join(' ')).toHaveLength(6), { timeout: 5000 });
    const reply = requests[5]!.res;
    const call = { type: 'function_call', name: 'fixture_host_only', id: 'fc_1', call_id: 'call_1', arguments: '{}' };
    reply.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const event of [
      { type: 'response.output_item.added', item: { ...call, arguments: '' } },
      { type: 'response.output_item.done', item: call },
      { type: 'response.completed', response: { id: 'resp_5', status: 'completed', output: [call] } },
    ]) reply.write('data: ' + JSON.stringify(event) + '\n\n');
    reply.end();
    await vi.waitFor(() => expect(logs.join(' ')).toContain('requested a tool or interaction'), { timeout: 3000 });
    expect(parentRequest).not.toHaveBeenCalled();
    expect((await client.inbox(id)).messages.map(m => m.id)).toEqual([attempted.message.id]);
    // The new opt-in covers a named question on the selected session only.
    await client.setSessionPolicy(id, { receiveFrom: [] });
    await client.setSessionPolicy(to, { autoAnswer: { enabled: true, from: ['jay'], routed: true } });
    const named = await other.tell({ from: peer.id, person: 'Ann', kind: 'question', body: 'Routed billing question' });
    expect(named.tell.to?.id).toBe(to);
    await vi.waitFor(() => expect(requests, logs.join(' ')).toHaveLength(7), { timeout: 5000 });
    checkTools(requests[6]!.tools);
    expect(JSON.stringify(requests[6]!.input)).toContain('Routed billing question');
    complete(6, 'Use cursor pagination.');
    await vi.waitFor(async () => expect((await other.inbox(peer.id)).messages).toContainEqual(expect.objectContaining({
      replyTo: named.tell.messageId, auto: true, passive: true, body: expect.stringContaining('Use cursor pagination.'),
    })), { timeout: 4000 });
    expect(JSON.stringify(await owner.request('thread/turns/list', { threadId, itemsView: 'full' }))).not.toMatch(/Routed billing question|Use cursor pagination/);
    abort.abort();
    await bridge;
    expect((await client.getSession(to)).status).toBe('offline');
  } finally {
    vi.unstubAllEnvs();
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
}, 35_000);

const desktop = bundledCodex();
it.runIf(desktop && supported(desktop))('validates a user install with only the Codex app available', async () => {
  const { home, env, close } = await agentFixture();
  try {
    mkdirSync(join(home, 'dist', 'cli'), { recursive: true });
    writeFileSync(join(home, 'dist', 'cli', 'main.js'), '');
    vi.stubEnv('PATH', '/usr/bin:/bin');
    expect(onPath('codex')).toBeUndefined();
    const options = { codexHome: env.CODEX_HOME, packageRoot: home };
    await installCodex(options);
    const file = join(env.CODEX_HOME, 'config.toml');
    expect(readFileSync(file, 'utf8')).toContain('[mcp_servers.comms]');
    await uninstallCodex(options);
    expect(readFileSync(file, 'utf8')).toBe('');
  } finally {
    vi.unstubAllEnvs();
    await close();
  }
});

/** The desktop application and ordinary CLI load the user config without a bridge.
 * Drive real tool calls through their app servers, with no model or user data. */
for (const [surface, binary] of [['CLI', onPath('codex')], ['desktop', desktop]] as const) {
  it.runIf(binary && supported(binary))('uses one inbox per native thread on Codex ' + surface, async () => {
    const { home, env, client, other, peer, close } = await agentFixture();
    const socket = join(home, 'app.sock');
    const rpc = new CodexConnection(socket);
    const project = join(home, 'project');
    mkdirSync(project);
    mkdirSync(env.CODEX_HOME);
    const config = codexMcpConfig(fileURLToPath(new URL('../src/cli/main.ts', import.meta.url)));
    writeFileSync(join(env.CODEX_HOME, 'config.toml'), [
      'model_provider = "offline"', 'model = "gpt-5.4"', 'check_for_update_on_startup = false',
      '[model_providers.offline]', 'name = "Offline"', 'base_url = "http://127.0.0.1:1/v1"', 'wire_api = "responses"',
      '[features]', 'plugins = false', 'shell_snapshot = false', '[analytics]', 'enabled = false',
      '[mcp_servers.comms]', ...Object.entries(config).map(([k, v]) => k + ' = ' + JSON.stringify(v)),
    ].join('\n'));
    const child = spawn(binary!, ['app-server', '--listen', 'unix://' + socket], { cwd: home, env, stdio: 'ignore' });
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    try {
      await vi.waitFor(() => expect(existsSync(socket)).toBe(true), { timeout: 5000 });
      const start = async (cwd: string) => {
        const { thread } = await rpc.request<{ thread: { id: string } }>('thread/start', {
          cwd, sandbox: 'read-only', approvalPolicy: 'never',
        });
        return thread.id;
      };
      const me = async (threadId: string) => {
        const result = await rpc.request<{ isError?: boolean; structuredContent: { session: { id: string; dir: string } } }>('mcpServer/tool/call',
          { threadId, server: 'comms', tool: 'whoami', arguments: {} });
        expect(result.isError, JSON.stringify(result)).not.toBe(true);
        return result.structuredContent.session;
      };
      const first = await start(project);
      const second = await start(project);
      const third = await start(home);
      expect(await client.listSessions({ user: 'ann' })).toEqual([]);
      await runCodexHook('SessionStart', JSON.stringify({ session_id: first, cwd: project }), { env });
      const [registered] = await client.listSessions({ user: 'ann' });
      const a = await me(first);
      expect(a.id).toBe(registered!.id);
      await client.setSessionPolicy(a.id, { receiveFrom: [] });
      const b = await me(second);
      const c = await me(third);
      expect(new Set([a.id, b.id, c.id]).size).toBe(3);
      expect((await me(first)).id).toBe(a.id);
      expect(await client.listSessions({ user: 'ann' })).toHaveLength(3);
      await expect(other.send({ from: peer.id, to: a.id, body: 'blocked' })).rejects.toMatchObject({ status: 403 });
      await other.send({ from: peer.id, to: b.id, body: 'only for B' });
      expect((await client.inbox(a.id)).messages).toHaveLength(0);
      expect((await client.inbox(b.id)).messages).toHaveLength(1);
      expect(a.dir).toBe('project');
      expect(b.dir).toBe('project');
      expect(c.dir).not.toBe('project');

      // Resolve a person with two live sessions through Codex's actual MCP
      // client. A second thread on the same transport cannot read the receipt.
      const billing = await other.registerSession({ key: 'payments', agent: 'claude-code', summary: 'Customer refunds' });
      const tool = (threadId: string, tool: string, args: Record<string, unknown>) =>
        rpc.request<{ isError?: boolean; structuredContent?: { tell?: { id: string; to: { id: string } }; task?: { id: string } } }>(
          'mcpServer/tool/call', { threadId, tool, server: 'comms', arguments: args });
      const sent = await tool(second, 'tell', { person: 'Jay', message: 'Are refunds ready?', kind: 'question' });
      expect(sent.isError).not.toBe(true);
      const tell = sent.structuredContent!.tell!;
      expect(tell.to.id).toBe(billing.id);
      const inbox = (await other.inbox(billing.id)).messages;
      expect(inbox).toMatchObject([{ from: { id: b.id }, routed: true }]);
      expect((await other.inbox(peer.id)).messages).toHaveLength(0);
      expect((await tool(second, 'tell_status', { tellId: tell.id })).structuredContent?.tell).toEqual(tell);
      const { message: answer } = await other.send({ from: billing.id, replyTo: inbox[0]!.id, body: 'Refunds are in staging.' });
      expect(answer.passive).toBe(true);
      expect((await tool(second, 'tell_status', { tellId: tell.id })).structuredContent).toMatchObject({
        answer: { id: answer.id, automatic: false, text: expect.stringContaining(answer.body) },
      });
      expect((await client.inbox(b.id)).messages.some(m => m.id === answer.id)).toBe(true);
      expect((await tool(first, 'tell_status', { tellId: tell.id })).isError).toBe(true);
      const proposed = await tool(second, 'tell', { person: 'Jay', message: 'Review refunds', kind: 'request' });
      expect(proposed.isError, JSON.stringify(proposed)).not.toBe(true);
      const taskId = proposed.structuredContent!.task!.id;
      expect((await tool(first, 'task_status', { taskId })).isError).toBe(true);
      expect((await tool(second, 'task_status', { taskId })).structuredContent?.task?.id).toBe(taskId);
      expect((await other.inbox(billing.id)).messages).toEqual(inbox);
      expect((await other.inbox(peer.id)).messages).toHaveLength(0);
    } finally {
      rpc.close();
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 2000);
      await exited;
      clearTimeout(timer);
      await close();
    }
  }, 20_000);
}
