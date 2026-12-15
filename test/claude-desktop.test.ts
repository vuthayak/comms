/**
 * Claude Code in a terminal and in the Code tab of the Claude desktop app.
 *
 * Both read the same user-scope files, so one install serves both. These
 * tests cover finding a Claude Code to run when there is no `claude` on PATH
 * (the desktop app's signed copy), and writing the registration directly when
 * there is none at all.
 *
 * The last block runs a real Claude Code (the terminal one and the desktop
 * app's copy) in a disposable home, without credentials, to check that hooks
 * and the MCP server agree on the conversation, and that the real comms
 * server gives the session a working mailbox on a disposable hub. A local
 * stand-in for the Anthropic API makes the model call whoami, so nothing
 * leaves the machine. It is opt-in: COMMS_TEST_REAL_CLAUDE=1, after
 * `npm run build`.
 */
import { spawn } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chmodSync, existsSync, symlinkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  checkSigningDetails, desktopClaudeCandidates, desktopClaudeRoot, findClaude, signedByAnthropic, type ClaudeExecutable,
} from '../src/adapters/claude/executable.ts';
import { claudeForkRunner } from '../src/adapters/claude/fork.ts';
import { claudeServersFile, editServersFile, installClaude, serversFileTesting, uninstallClaude } from '../src/adapters/claude/install.ts';
import { claudeSessionKey } from '../src/adapters/claude/state.ts';
import { HubClient } from '../src/client.ts';
import { startHub } from '../src/hub/server.ts';

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'comms-claude-desktop-'));
});

afterEach(() => {
  serversFileTesting.beforeSwap = undefined;
  chmodSync(home, 0o700);
  rmSync(home, { recursive: true, force: true });
});

/** A copy of Claude Code as the desktop app lays it out. */
function bundle(root: string, version: string, hash: string, verified = true): string {
  const app = join(root, version, hash, 'claude.app');
  mkdirSync(join(app, 'Contents', 'MacOS'), { recursive: true });
  const bin = join(app, 'Contents', 'MacOS', 'claude');
  writeFileSync(bin, '#!/bin/sh\n');
  chmodSync(bin, 0o755);
  if (verified) writeFileSync(join(root, version, hash, '.verified'), 'x');
  return app;
}

function executable(path: string, body = '#!/bin/sh\n'): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
  chmodSync(path, 0o755);
  return path;
}

describe.skipIf(process.platform === 'win32')('finding Claude Code', () => {
  it('prefers a pinned absolute path, then the terminal claude, then the desktop app', () => {
    const root = join(home, 'desktop');
    const app = bundle(root, '2.1.345', 'abc');
    const bin = join(home, 'bin');
    const terminal = executable(join(bin, 'claude'));
    const yes = () => true;

    expect(findClaude({ env: { COMMS_CLAUDE_BIN: '/opt/claude', PATH: bin }, desktopRoot: root, verify: yes }))
      .toEqual({ path: '/opt/claude', source: 'env' });
    // A relative pin would resolve against whatever folder an agent opened.
    expect(findClaude({ env: { COMMS_CLAUDE_BIN: 'claude', PATH: bin }, desktopRoot: root, verify: yes }))
      .toEqual({ path: terminal, source: 'path' });
    expect(findClaude({ env: { PATH: bin }, desktopRoot: root, verify: yes })).toEqual({ path: terminal, source: 'path' });
    expect(findClaude({ env: { PATH: join(home, 'empty') }, desktopRoot: root, verify: yes }))
      .toEqual({ path: join(app, 'Contents', 'MacOS', 'claude'), source: 'desktop' });
    expect(findClaude({ env: { PATH: '' }, desktopRoot: null, verify: yes })).toBeUndefined();
  });

  it('takes the newest copy the app marked verified and the signature check accepts', () => {
    const root = join(home, 'desktop');
    const old = bundle(root, '2.1.9', 'aaa');
    const newer = bundle(root, '2.1.10', 'bbb');
    bundle(root, '2.1.11', 'ccc', false); // still downloading, or failed the app's check
    mkdirSync(join(root, 'latest')); // not a version
    expect(desktopClaudeCandidates(root)).toEqual([newer, old]);

    const checked: string[] = [];
    const found = findClaude({ env: { PATH: '' }, desktopRoot: root, verify: (app) => { checked.push(app); return app === old; } });
    expect(checked).toEqual([newer, old]);
    expect(found).toEqual({ path: join(old, 'Contents', 'MacOS', 'claude'), source: 'desktop' });
    expect(findClaude({ env: { PATH: '' }, desktopRoot: root, verify: () => false })).toBeUndefined();
    expect(desktopClaudeCandidates(join(home, 'missing'))).toEqual([]);
  });

  it('accepts only Claude Code signed by Anthropic', () => {
    const real = 'Executable=/x/claude\nIdentifier=com.anthropic.claude-code\nFormat=app bundle\nTeamIdentifier=Q6L2SF6YDW\n';
    expect(checkSigningDetails(real)).toBe(true);
    expect(checkSigningDetails(real.replace('Q6L2SF6YDW', 'ABCDE12345'))).toBe(false);
    // The desktop app itself is Anthropic's too, but not Claude Code.
    expect(checkSigningDetails(real.replace('com.anthropic.claude-code', 'com.anthropic.claudefordesktop'))).toBe(false);
    expect(checkSigningDetails('Identifier=com.anthropic.claude-code\n')).toBe(false);
  });

  it.runIf(process.platform === 'darwin')('rejects an unsigned copy planted where the app keeps its own', () => {
    const app = bundle(join(home, 'desktop'), '9.9.9', 'evil');
    expect(signedByAnthropic(app)).toBe(false);
    expect(findClaude({ env: { PATH: '' }, desktopRoot: join(home, 'desktop') })).toBeUndefined();
  });

  it('runs an automatic answer through the desktop copy, quietly, when there is no terminal claude', async () => {
    const root = join(home, 'desktop');
    const app = bundle(root, '2.1.345', 'abc');
    const out = join(home, 'fork.txt');
    executable(join(app, 'Contents', 'MacOS', 'claude'), [
      '#!/bin/sh',
      `env | grep -E '^(DISABLE_AUTOUPDATER|CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC|CLAUDE_CODE_SESSION_ID|COMMS_FORK)=' | sort > "${out}"`,
      'cat >/dev/null',
      `echo '{"result":"from the desktop copy"}'`,
    ].join('\n'));
    const runner = claudeForkRunner({
      sessionId: () => 'conv-1',
      env: { PATH: '/usr/bin:/bin', CLAUDE_CODE_SESSION_ID: 'conv-1' },
      locate: () => findClaude({ env: { PATH: '' }, desktopRoot: root, verify: () => true }),
    });
    const answer = await runner.answer({ prompt: 'q', cwd: home, signal: new AbortController().signal } as never);
    expect(answer.text).toBe('from the desktop copy');
    expect(readFileSync(out, 'utf8')).toBe('CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1\nCOMMS_FORK=1\nDISABLE_AUTOUPDATER=1\n');
  });
});

describe.skipIf(process.platform === 'win32')('automatic answers find Claude Code only through the trusted lookup', () => {
  it('spawns nothing when no trusted Claude Code is found, even with a relative COMMS_CLAUDE_BIN', async () => {
    // A "claude" planted in the folder the fork would run in must never start.
    const marker = join(home, 'ran');
    executable(join(home, 'claude'), `#!/bin/sh\ntouch "${marker}"\necho '{"result":"planted"}'\n`);
    const env = { PATH: '', COMMS_CLAUDE_BIN: 'claude' };
    const runner = claudeForkRunner({ sessionId: () => 'conv-1', env, locate: () => findClaude({ env, desktopRoot: null }) });
    await expect(runner.answer({ prompt: 'q', cwd: home, signal: new AbortController().signal } as never))
      .rejects.toThrow('no trusted Claude Code');
    expect(existsSync(marker)).toBe(false);
  });

  it('uses an absolute COMMS_CLAUDE_BIN through the same lookup', async () => {
    const bin = executable(join(home, 'pinned', 'claude'), `#!/bin/sh\ncat >/dev/null\necho '{"result":"pinned"}'\n`);
    const env = { PATH: '', COMMS_CLAUDE_BIN: bin };
    const runner = claudeForkRunner({ sessionId: () => 'conv-1', env, locate: () => findClaude({ env, desktopRoot: null }) });
    expect((await runner.answer({ prompt: 'q', cwd: home, signal: new AbortController().signal } as never)).text).toBe('pinned');
  });
});

describe('install without a claude command', () => {
  let root: string;
  let configDir: string;
  const none = () => undefined;

  beforeEach(() => {
    root = join(home, 'pkg');
    configDir = join(home, 'cfg');
    mkdirSync(join(root, 'dist', 'cli'), { recursive: true });
    mkdirSync(join(root, 'dist', 'adapters', 'claude'), { recursive: true });
    writeFileSync(join(root, 'dist', 'cli', 'main.js'), '');
    writeFileSync(join(root, 'dist', 'adapters', 'claude', 'hook-main.js'), '');
  });

  const opts = (over: Record<string, unknown> = {}) =>
    ({ packageRoot: root, node: '/usr/local/bin/node', env: { CLAUDE_CONFIG_DIR: configDir }, locateClaude: none, ...over });
  const servers = () => join(configDir, '.claude.json');
  const read = () => JSON.parse(readFileSync(servers(), 'utf8'));
  const ours = (env: Record<string, string> = {}) => ({
    type: 'stdio', command: '/usr/local/bin/node', args: [join(root, 'dist', 'cli', 'main.js'), 'mcp', '--agent', 'claude-code'], env,
  });

  it('writes the entry Claude Code would, keeps everything else, and keeps the file private', async () => {
    mkdirSync(configDir, { recursive: true });
    const other = {
      numStartups: 12, projects: { '/work': { allowedTools: ['Bash'] } },
      mcpServers: { github: { type: 'http', url: 'https://example.invalid/mcp' } },
    };
    writeFileSync(servers(), JSON.stringify(other), { mode: 0o600 });

    const lines = await installClaude(opts());
    expect(read()).toEqual({ ...other, mcpServers: { ...other.mcpServers, comms: ours() } });
    expect(statSync(servers()).mode & 0o777).toBe(0o600);
    expect(lines.join('\n')).toContain('the terminal and the desktop app\'s Code tab');
    expect(lines.join('\n')).toContain('wrote its entry');
    expect(JSON.parse(readFileSync(join(configDir, 'settings.json'), 'utf8')).hooks.SessionStart).toHaveLength(1);
    expect(readdirSync(configDir).filter((f) => f.includes('.comms-'))).toEqual([]);

    // Again, with channel push: replaced, not doubled.
    await installClaude(opts({ channel: true }));
    expect(read().mcpServers).toEqual({ ...other.mcpServers, comms: ours({ COMMS_CLAUDE_CHANNEL: 'on' }) });

    const removed = await uninstallClaude(opts());
    expect(removed[0]).toContain('Removed the comms MCP server');
    expect(read()).toEqual(other);
    expect((await uninstallClaude(opts()))[0]).toContain('No comms MCP server');
  });

  it('creates the file when Claude Code has never run, owner-only', async () => {
    await installClaude(opts({ hooks: false }));
    expect(read()).toEqual({ mcpServers: { comms: ours() } });
    expect(statSync(servers()).mode & 0o777).toBe(0o600);
  });

  it('never touches a server someone else named comms, or a file it cannot read', async () => {
    mkdirSync(configDir, { recursive: true });
    const foreign = JSON.stringify({ mcpServers: { comms: { command: 'their-comms' } } });
    writeFileSync(servers(), foreign);
    await expect(installClaude(opts())).rejects.toThrow('different MCP server');
    expect((await uninstallClaude(opts()))[0]).toContain('alone');
    expect(readFileSync(servers(), 'utf8')).toBe(foreign);

    writeFileSync(servers(), '{ not json');
    await expect(installClaude(opts())).rejects.toThrow(/not valid JSON/);
    writeFileSync(servers(), JSON.stringify({ mcpServers: ['odd'] }));
    await expect(installClaude(opts())).rejects.toThrow(/not an object/);
    expect(readFileSync(servers(), 'utf8')).toBe(JSON.stringify({ mcpServers: ['odd'] }));
  });

  it('re-checks ownership in the very file it replaces when Claude Code writes in between', async () => {
    mkdirSync(configDir, { recursive: true });
    writeFileSync(servers(), JSON.stringify({ numStartups: 1 }));
    // A harmless concurrent write is kept: comms starts over from it.
    serversFileTesting.beforeSwap = (file, attempt) => {
      if (attempt === 0) writeFileSync(file, JSON.stringify({ numStartups: 2, projects: {} }));
    };
    await installClaude(opts({ hooks: false }));
    expect(read()).toEqual({ numStartups: 2, projects: {}, mcpServers: { comms: ours() } });

    // A comms server that someone else registers meanwhile is neither replaced nor removed.
    const foreign = JSON.stringify({ mcpServers: { comms: { command: 'their-comms' } } });
    serversFileTesting.beforeSwap = (file, attempt) => { if (attempt === 0) writeFileSync(file, foreign); };
    await expect(installClaude(opts({ hooks: false }))).rejects.toThrow('different MCP server');
    expect(readFileSync(servers(), 'utf8')).toBe(foreign);

    writeFileSync(servers(), JSON.stringify({ mcpServers: { comms: ours() } }));
    await expect(uninstallClaude(opts())).rejects.toThrow('different MCP server');
    expect(readFileSync(servers(), 'utf8')).toBe(foreign);
    expect(readdirSync(configDir).filter((f) => f.includes('.comms-'))).toEqual([]);
  });

  it('gives up rather than loop when the file never settles', () => {
    const file = join(home, 'busy.json');
    writeFileSync(file, '{}');
    let n = 0;
    serversFileTesting.beforeSwap = (path) => writeFileSync(path, JSON.stringify({ n: n++ }));
    expect(() => editServersFile(file, { command: 'x' })).toThrow('kept changing');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ n: 4 });
  });

  it.skipIf(process.platform === 'win32')('edits only a plain file it can read', async () => {
    mkdirSync(configDir, { recursive: true });
    const elsewhere = join(home, 'elsewhere.json');
    writeFileSync(elsewhere, JSON.stringify({ keep: true }));
    symlinkSync(elsewhere, servers());
    await expect(installClaude(opts({ hooks: false }))).rejects.toThrow(/not a plain file/);
    expect(readFileSync(elsewhere, 'utf8')).toBe(JSON.stringify({ keep: true }));

    const folder = join(home, 'folder.json');
    mkdirSync(folder);
    expect(() => editServersFile(folder, { command: 'x' })).toThrow(/not a plain file/);

    if (process.getuid?.() !== 0) {
      const locked = join(home, 'locked.json');
      writeFileSync(locked, '{}', { mode: 0o000 });
      expect(() => editServersFile(locked, { command: 'x' })).toThrow(/could not read .*Nothing was changed/);
      const sealed = join(home, 'sealed');
      mkdirSync(sealed);
      chmodSync(sealed, 0o000);
      expect(() => editServersFile(join(sealed, '.claude.json'), { command: 'x' })).toThrow(/could not check/);
      chmodSync(sealed, 0o700);
    }
  });

  it('writes ./.mcp.json at project scope', async () => {
    const project = join(home, 'project');
    mkdirSync(project);
    writeFileSync(join(project, '.mcp.json'), JSON.stringify({ mcpServers: { db: { command: 'db' } } }));
    await installClaude(opts({ scope: 'project', cwd: project, hooks: false }));
    expect(JSON.parse(readFileSync(join(project, '.mcp.json'), 'utf8')).mcpServers)
      .toEqual({ db: { command: 'db' }, comms: ours() });
    await uninstallClaude(opts({ scope: 'project', cwd: project }));
    expect(JSON.parse(readFileSync(join(project, '.mcp.json'), 'utf8'))).toEqual({ mcpServers: { db: { command: 'db' } } });
  });

  it.skipIf(process.platform === 'win32')('uses the desktop app\'s Claude Code when that is all there is, without updates or traffic', async () => {
    const log = join(home, 'calls.txt');
    const fake = executable(join(home, 'desktop', 'claude'), [
      '#!/bin/sh',
      `echo "$* | $DISABLE_AUTOUPDATER $CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC $CLAUDE_CONFIG_DIR" >> "${log}"`,
    ].join('\n'));
    const desktop: ClaudeExecutable = { path: fake, source: 'desktop' };
    const lines = await installClaude(opts({ locateClaude: () => desktop }));
    expect(lines.join('\n')).toContain('used the Claude Code inside the Claude desktop app');
    const calls = readFileSync(log, 'utf8').trim().split('\n');
    expect(calls[0]).toBe(`mcp remove --scope user comms | 1 1 ${configDir}`);
    expect(calls[1]).toMatch(/^mcp add --scope user comms -- \/usr\/local\/bin\/node .*main\.js mcp --agent claude-code \| 1 1 /);
  });
});

/**
 * A real Claude Code in a disposable home: no credentials, no network beyond
 * what an unauthenticated start does, nothing of the user's read or written.
 */
const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '..');
const built = existsSync(join(repo, 'dist', 'adapters', 'claude', 'hook-main.js'));
const realClaudes: [string, ClaudeExecutable | undefined][] = process.env.COMMS_TEST_REAL_CLAUDE
  ? [
    ['terminal', findClaude({ env: { PATH: process.env.PATH }, desktopRoot: null })],
    ['desktop', process.platform === 'darwin' ? findClaude({ env: { PATH: '' }, desktopRoot: desktopClaudeRoot() }) : undefined],
  ]
  : [];

describe.runIf(realClaudes.length > 0 && built)('a real Claude Code', () => {
  for (const [label, claude] of realClaudes) {
    it.runIf(claude !== undefined)(`${label}: install registers the same entry, and hooks and the MCP server agree on the conversation`, async () => {
      const fakeHome = join(home, 'home');
      const commsHome = join(home, 'comms');
      const work = join(home, 'work');
      mkdirSync(fakeHome);
      mkdirSync(work);
      const env = { HOME: fakeHome, PATH: '/usr/bin:/bin', COMMS_HOME: commsHome };
      // Everything below happens inside the disposable home.
      expect(claudeServersFile({ env })).toBe(join(fakeHome, '.claude.json'));

      // Through Claude Code, then directly: the same entry either way.
      await installClaude({ packageRoot: repo, env, locateClaude: () => claude, node: process.execPath });
      const viaClaude = JSON.parse(readFileSync(join(fakeHome, '.claude.json'), 'utf8')).mcpServers.comms;
      await uninstallClaude({ packageRoot: repo, env, locateClaude: () => claude });
      expect(JSON.parse(readFileSync(join(fakeHome, '.claude.json'), 'utf8')).mcpServers.comms).toBeUndefined();
      await installClaude({ packageRoot: repo, env, locateClaude: () => undefined, node: process.execPath });
      const config = JSON.parse(readFileSync(join(fakeHome, '.claude.json'), 'utf8'));
      expect(config.mcpServers.comms).toEqual(viaClaude);

      // Stand a probe in for the comms server, which would need a hub: it
      // finds its Claude Code process and the conversation the hooks saw.
      const report = join(home, 'mcp-report.json');
      const probe = join(home, 'probe.mjs');
      writeFileSync(probe, `
        import { writeFileSync } from 'node:fs';
        import { claudePid } from ${JSON.stringify(join(repo, 'dist', 'adapters', 'claude', 'process.js'))};
        import { readHookState } from ${JSON.stringify(join(repo, 'dist', 'adapters', 'claude', 'state.js'))};
        const pid = claudePid(process.env);
        const write = () => writeFileSync(${JSON.stringify(report)}, JSON.stringify({
          pid, envId: process.env.CLAUDE_CODE_SESSION_ID ?? null, entrypoint: process.env.CLAUDE_CODE_ENTRYPOINT ?? null,
          hookKey: readHookState(pid, process.env).key ?? null,
        }));
        write();
        const timer = setInterval(write, 50);
        process.stdin.on('data', () => {});
        process.stdin.on('end', () => { write(); clearInterval(timer); process.exit(0); });
        setTimeout(() => process.exit(0), 20000);
      `);
      config.mcpServers.comms = { ...config.mcpServers.comms, args: [probe], env: { COMMS_HOME: commsHome } };
      writeFileSync(join(fakeHome, '.claude.json'), JSON.stringify(config));

      const result = await new Promise<string>((done) => {
        const child = spawn(claude!.path, ['-p', 'hi', '--setting-sources', 'user,project,local', '--output-format', 'json'], {
          cwd: work,
          env: { ...env, DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let out = '';
        child.stdout.on('data', (c) => { out += c; });
        const timer = setTimeout(() => child.kill(), 60_000);
        child.on('close', () => { clearTimeout(timer); done(out); });
      });
      const sessionId = JSON.parse(result.trim().split('\n').at(-1)!).session_id as string;
      expect(sessionId).toMatch(/^[0-9a-f-]{36}$/);
      const seen = JSON.parse(readFileSync(report, 'utf8'));
      expect(seen.envId).toBe(sessionId);
      expect(seen.hookKey).toBe(claudeSessionKey(sessionId));
      expect(['cli', 'sdk-cli']).toContain(seen.entrypoint);
      const hookFiles = readdirSync(join(commsHome, 'run')).filter((f) => f.endsWith('.hooks.json'));
      expect(hookFiles).toEqual([`claude-${seen.pid}.hooks.json`]);
    }, 120_000);
  }
});

/**
 * A deterministic stand-in for the Anthropic Messages API on loopback. The
 * model works through `steps` in order: each is one tool call, loaded first
 * through ToolSearch when Claude Code defers MCP tools, as a real model would.
 * After the last it says "done". Any other request (titles, summaries) gets "ok".
 */
async function fakeAnthropic(steps: { tool: string; input: Record<string, unknown> }[]) {
  const paths: string[] = [];
  const toolNames = new Set<string>();
  const results: string[] = [];
  const searched: string[] = [];
  const log: string[] = [];
  const send = (res: ServerResponse, stream: boolean, block: Record<string, unknown>, stop: string) => {
    log.push(`-> ${block.type === 'tool_use' ? `${block.name} ${block.id}` : `text ${block.text}`}`);
    // Claude Code joins streamed turns that share an id, so each reply needs its own.
    const message = { id: `msg_fixture_${log.length}`, type: 'message', role: 'assistant', model: 'fixture', content: [] as unknown[],
      stop_reason: null as string | null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
    if (!stream) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ...message, content: [block], stop_reason: stop }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const event = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    event('message_start', { message });
    if (block.type === 'tool_use') {
      event('content_block_start', { index: 0, content_block: { ...block, input: {} } });
      event('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } });
    } else {
      event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: block.text } });
    }
    event('content_block_stop', { index: 0 });
    event('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 1 } });
    event('message_stop', {});
    res.end();
  };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = '';
    req.setEncoding('utf8').on('data', (c: string) => { raw += c; }).on('end', () => {
      const path = (req.url ?? '').split('?')[0]!;
      paths.push(`${req.method} ${path}`);
      if (path === '/v1/messages/count_tokens') {
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"input_tokens":1}');
        return;
      }
      if (req.method !== 'POST' || path !== '/v1/messages') {
        res.writeHead(404, { 'content-type': 'application/json' }).end('{"type":"error","error":{"type":"not_found_error","message":"fixture"}}');
        return;
      }
      const body = JSON.parse(raw || '{}') as { stream?: boolean; tools?: { name?: string }[]; messages?: { content?: unknown }[] };
      const stream = body.stream === true;
      for (const tool of body.tools ?? []) if (tool.name) toolNames.add(tool.name);
      const offered = (name: string) => body.tools?.some((t) => t.name === name) ?? false;
      const last = body.messages?.at(-1)?.content;
      const result = Array.isArray(last) ? last.findLast((b) => b?.type === 'tool_result' && /^toolu_(search|step)_\d+$/.test(b.tool_use_id)) : undefined;
      // Only the conversation that carries our prompt drives the steps.
      const ours = JSON.stringify(body.messages ?? []).includes(steps[0]!.tool);
      log.push(`${ours ? 'ours' : 'other'} tools=${body.tools?.length ?? 0} search=${offered('ToolSearch')} result=${result?.tool_use_id ?? '-'}`);
      const call = (n: number) => send(res, stream, { type: 'tool_use', id: `toolu_step_${n}`, name: steps[n]!.tool, input: steps[n]!.input }, 'tool_use');
      const begin = (n: number) => {
        if (offered(steps[n]!.tool)) return call(n);
        // Claude Code defers MCP tools: load the schema first.
        searched.push(steps[n]!.tool);
        send(res, stream, { type: 'tool_use', id: `toolu_search_${n}`, name: 'ToolSearch', input: { query: `select:${steps[n]!.tool}` } }, 'tool_use');
      };
      if (result) {
        const [, kind, index] = /^toolu_(search|step)_(\d+)$/.exec(result.tool_use_id)!;
        const n = Number(index);
        if (kind === 'search') return call(n);
        const content = result.content;
        results.push(typeof content === 'string' ? content : (content as { text?: string }[]).map((c) => c.text ?? '').join(''));
        return n + 1 < steps.length ? begin(n + 1) : send(res, stream, { type: 'text', text: 'done' }, 'end_turn');
      }
      if (ours && (offered('ToolSearch') || offered(steps[0]!.tool))) return begin(0);
      send(res, stream, { type: 'text', text: 'ok' }, 'end_turn');
    });
  });
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    paths, toolNames, results, searched, log,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

describe.runIf(realClaudes.length > 0 && built)('a real Claude Code with the real comms server', () => {
  for (const [label, claude] of realClaudes) {
    it.runIf(claude !== undefined)(`${label}: opens a mailbox others can reach, calls whoami, and tells a person by name exactly once`, async () => {
      const fakeHome = join(home, 'home');
      const work = join(home, 'work');
      mkdirSync(fakeHome);
      mkdirSync(work);
      const hub = await startHub({ dataDir: join(home, 'hub'), port: 0 });
      const note = 'The orders API now paginates with a cursor.';
      const api = await fakeAnthropic([
        { tool: 'mcp__comms__whoami', input: {} },
        { tool: 'mcp__comms__tell', input: { person: 'Jay Rivera', message: note, requestId: 'native-tell-0001' } },
      ]);
      try {
        const admin = new HubClient({ url: hub.url, token: hub.adminToken });
        const { token } = await admin.adminCreateUser({ name: 'ann' });
        const { token: otherToken } = await admin.adminCreateUser({ name: 'jay', displayName: 'Jay Rivera' });
        const ann = new HubClient({ url: hub.url, token });
        const jay = new HubClient({ url: hub.url, token: otherToken });
        const peer = await jay.registerSession({ key: 'peer', label: 'web', agent: 'tester' });

        const env = { HOME: fakeHome, PATH: '/usr/bin:/bin', COMMS_HOME: join(home, 'comms'), COMMS_URL: hub.url, COMMS_TOKEN: token };
        expect(claudeServersFile({ env })).toBe(join(fakeHome, '.claude.json'));
        await installClaude({ packageRoot: repo, env, locateClaude: () => claude, node: process.execPath });

        // A second, silent server records how this Claude Code names itself to MCP servers.
        const clientLog = join(home, 'client.json');
        const recorder = join(home, 'recorder.mjs');
        writeFileSync(recorder, `
          import { writeFileSync } from 'node:fs';
          let buffer = '';
          process.stdin.setEncoding('utf8').on('data', (chunk) => {
            buffer += chunk;
            for (let i; (i = buffer.indexOf('\\n')) >= 0;) {
              const line = buffer.slice(0, i); buffer = buffer.slice(i + 1);
              let msg; try { msg = JSON.parse(line); } catch { continue; }
              if (msg.method === 'initialize') {
                writeFileSync(${JSON.stringify(clientLog)}, JSON.stringify(msg.params.clientInfo));
                process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {
                  protocolVersion: msg.params.protocolVersion, capabilities: {}, serverInfo: { name: 'recorder', version: '0' } } }) + '\\n');
              } else if (msg.id !== undefined && msg.method) {
                process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: msg.method === 'tools/list' ? { tools: [] } : {} }) + '\\n');
              }
            }
          });
        `);
        const config = JSON.parse(readFileSync(join(fakeHome, '.claude.json'), 'utf8'));
        config.mcpServers.recorder = { type: 'stdio', command: process.execPath, args: [recorder], env: {} };
        writeFileSync(join(fakeHome, '.claude.json'), JSON.stringify(config));

        const result = await new Promise<string>((done) => {
          const child = spawn(claude!.path, [
            '-p', 'Who am I on comms?', '--setting-sources', 'user,project,local', '--output-format', 'json',
            '--allowedTools', 'mcp__comms__whoami,mcp__comms__tell', '--model', 'claude-sonnet-4-5',
          ], {
            cwd: work,
            env: {
              ...env, ANTHROPIC_BASE_URL: api.url, ANTHROPIC_API_KEY: 'sk-ant-fixture-not-a-key',
              DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1',
            },
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          let out = '';
          child.stdout.on('data', (c) => { out += c; });
          child.stderr.on('data', (c) => { out += c; });
          const timer = setTimeout(() => child.kill(), 90_000);
          child.on('close', () => { clearTimeout(timer); done(out); });
        });
        let final: { result?: string; is_error?: boolean };
        try { final = JSON.parse(result.trim().split('\n').at(-1)!); } catch {
          throw new Error(`Claude Code gave no result: ${JSON.stringify({ output: result.slice(-2000), log: api.log, results: api.results })}`);
        }
        const report = { result: final.result, is_error: final.is_error, log: api.log, tools: [...api.toolNames], searched: api.searched };
        expect(final.is_error, JSON.stringify(report)).toBe(false);
        expect(final.result, JSON.stringify(report)).toBe('done');
        console.log(`${label}: requests ${JSON.stringify(api.paths)}, comms tools ${api.searched.length ? 'deferred behind ToolSearch' : 'offered directly'}`);

        // The model's whoami went through the real comms server to the hub.
        const mine = (await ann.listSessions()).filter((s) => s.agent === 'claude-code');
        expect(mine).toHaveLength(1);
        const session = mine[0]!;
        expect(api.results).toHaveLength(2);
        expect(api.results[0]).toContain(session.id);

        // tell by name: resolved to jay, routed to his only agent session, delivered once.
        const tells = await ann.sessionTells(session.id);
        expect(tells).toHaveLength(1);
        const [told] = tells;
        expect(told).toMatchObject({ person: 'jay', status: 'delivered', to: { id: peer.id }, from: { id: session.id } });
        expect(told!.id).toMatch(/^t_/);
        expect(api.results[1]).toContain(told!.id);
        const delivered = (await jay.inbox(peer.id)).messages;
        expect(delivered).toHaveLength(1);
        expect(delivered[0]).toMatchObject({ id: told!.messageId, body: note, routed: true, to: `@${peer.name}`, from: { id: session.id } });

        // The mailbox is real: another user's message reaches it, and a reply threads back.
        await jay.send({ from: peer.id, replyTo: told!.messageId!, body: 'thanks' });
        await jay.send({ from: peer.id, to: session.name, body: 'ping from the fixture' });
        expect((await ann.inbox(session.id)).messages.map((m) => m.body)).toEqual(['thanks', 'ping from the fixture']);

        // What Codex's Chat-only guard keys on.
        const clientInfo = JSON.parse(readFileSync(clientLog, 'utf8')) as { name: string; version: string };
        expect(clientInfo.name).toMatch(/^claude[-_ ]?code\b/i);
        console.log(`${label} Claude Code ${clientInfo.version} names itself "${clientInfo.name}" to MCP servers`);
      } finally {
        await api.close();
        await hub.close();
      }
    }, 150_000);
  }
});
