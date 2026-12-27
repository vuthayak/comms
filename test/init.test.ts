import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as executables from '../src/adapters/executables.ts';
import * as codex from '../src/adapters/codex/install.ts';
import { CURSOR_MATCHER } from '../src/adapters/cursor/index.ts';
import { detected } from '../src/cli/init.ts';
import { integrations } from '../src/cli/integrations.ts';
import { claudeDesktopFile } from '../src/cli/stdio.ts';
import { runCli } from '../src/cli/main.ts';
import { clientFromConfig, configPath, readConfigFile, saveConfig } from '../src/config.ts';
import { agentFixture } from './agent-fixture.ts';

let home: string;
let dir: string;

async function cli(args: string[], selection?: string) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(args, {
    out: (s) => out.push(s), err: (s) => err.push(s), interactive: selection !== undefined,
    stdin: async () => selection ?? '',
  });
  return { code, stdout: out.join('\n'), text: [...out, ...err].join('\n') };
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'comms-init-'));
  dir = join(home, '.comms');
  vi.stubEnv('HOME', home);
  vi.stubEnv('COMMS_HOME', dir);
  vi.stubEnv('PATH', home);
  vi.stubEnv('XDG_CONFIG_HOME', join(home, '.config'));
  vi.stubEnv('APPDATA', join(home, 'AppData', 'Roaming'));
  for (const key of ['COMMS_CONFIG', 'COMMS_URL', 'COMMS_TOKEN']) vi.stubEnv(key, undefined);
  vi.spyOn(executables, 'macApplications').mockReturnValue([join(home, 'Applications')]);
  vi.spyOn(codex, 'builtCli').mockReturnValue(join(home, 'dist', 'cli', 'main.js'));
});

afterEach(async () => {
  try {
    await cli(['local', 'stop']);
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
});

describe.skipIf(process.platform === 'win32')('local setup', () => {
  it('starts a private hub, never prints credentials, and retains the address, mail and policy on restart', async () => {
    expect((await cli(['local', 'status'])).text).toContain('stopped');
    const first = await cli(['init', '--agents', 'none']);
    expect(first.code, first.text).toBe(0);
    expect(first.text).toContain('After a reboot, run comms local start');
    expect(first.text).toContain('Run comms doctor to check the setup.');
    expect(first.text).toContain('Use comms to show me who\'s online.');
    const config = readConfigFile();
    expect(config.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(first.text).not.toContain(config.token);
    expect(statSync(configPath()).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, 'local')).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, 'local', 'client.json')).mode & 0o777).toBe(0o600);
    const client = clientFromConfig();
    expect((await client.me()).name).toBe('local');
    expect((await client.health()).features?.shareWork).toBe(false);
    expect((await client.getPolicy()).autoAnswer.enabled).toBe(false);
    const target = await client.registerSession({ key: 'one', agent: 'test' });
    expect((await cli(['send', target.name, 'hello'])).code).toBe(0);
    expect((await cli(['policy', '--auto-answer', 'on', '--auto-answer-from', 'local'])).code).toBe(0);
    expect((await cli(['init', '--agents', 'none'])).code).toBe(0);
    expect((await cli(['local', 'stop'])).code).toBe(0);
    expect((await cli(['local', 'status'])).text).toContain('stopped');
    expect((await cli(['local', 'start', '--share-work'])).code).toBe(0);
    expect(readConfigFile()).toEqual(config);
    expect((await client.health()).features?.shareWork).toBe(true);
    expect((await client.getPolicy()).autoAnswer).toEqual({ enabled: true, from: ['local'] });
    expect((await client.inbox(target.id)).messages[0]?.body).toBe('hello');
  }, 15_000);

  it('detects agents, respects selection, and preserves Cursor settings through repeated install and uninstall', async () => {
    expect(homedir()).toBe(home);
    const folder = join(home, '.cursor');
    const path = join(folder, 'mcp.json');
    mkdirSync(folder);
    const hookPath = join(folder, 'hooks.json');
    const otherHooks = { version: 1, hooks: { preToolUse: [{ command: 'custom' }], stop: [] }, keep: true };
    const hooks = () => JSON.parse(readFileSync(hookPath, 'utf8'));
    writeFileSync(hookPath, JSON.stringify(otherHooks));
    const other = { mcpServers: { unrelated: { command: 'custom' } }, keep: true };
    writeFileSync(path, JSON.stringify(other));
    const initial = await cli(['init']);
    expect(initial.text).toContain('Detected agents  cursor');
    const read = () => JSON.parse(readFileSync(path, 'utf8'));
    expect(read()).toEqual(other);
    expect((await cli(['init'], '')).code).toBe(0);
    expect(read().mcpServers.comms.args.slice(1)).toEqual(['mcp', '--agent', 'cursor']);
    expect(readFileSync(path, 'utf8')).not.toContain(readConfigFile().token);
    const installed = read();
    const installedHooks = hooks();
    expect(installedHooks.hooks.preToolUse).toEqual([{ command: 'custom' }, {
      matcher: CURSOR_MATCHER, command: expect.stringContaining('hook-main.js'),
    }]);
    expect(readFileSync(hookPath, 'utf8')).not.toContain(readConfigFile().token);
    expect((await cli(['init', '--agents', 'cursor'])).code).toBe(0);
    expect(hooks()).toEqual(installedHooks);
    writeFileSync(hookPath, JSON.stringify(otherHooks));
    expect((await integrations()).cursor).toMatchObject({ state: 'ours', needsHook: true });
    expect((await cli(['install', 'cursor'])).code).toBe(0);
    expect(hooks()).toEqual(installedHooks);
    expect((await integrations()).cursor.needsHook).toBeUndefined();
    expect(read()).toEqual(installed);
    expect((await cli(['uninstall', 'cursor'])).code).toBe(0);
    expect(read()).toEqual(other);
    expect(hooks()).toEqual(otherHooks);
    const foreign = JSON.stringify({ mcpServers: { comms: { command: 'other' } } });
    writeFileSync(path, foreign);
    expect((await cli(['init', '--agents', 'cursor'])).code).toBe(1);
    expect((await cli(['uninstall', 'cursor'])).code).toBe(1);
    expect(readFileSync(path, 'utf8')).toBe(foreign);
    expect(hooks()).toEqual(otherHooks);
  }, 12_000);

  it('checks both Cursor files before changing either and refuses a shared key', async () => {
    const folder = join(home, '.cursor');
    mkdirSync(folder);
    const mcp = join(folder, 'mcp.json');
    const hook = join(folder, 'hooks.json');
    expect((await cli(['mcp', '--agent', 'cursor', '--key', 'shared'])).code).toBe(2);
    expect((await cli(['install', 'cursor', '--no-hooks'])).code).toBe(2);
    for (const invalid of ['bad json', '{"version":2}', '{"hooks":{"preToolUse":{}}}']) {
      writeFileSync(hook, invalid);
      expect((await cli(['install', 'cursor'])).code).toBe(1);
      expect(existsSync(mcp)).toBe(false);
      expect(readFileSync(hook, 'utf8')).toBe(invalid);
    }
    rmSync(hook);
    writeFileSync(mcp, '{}');
    symlinkSync(mcp, hook);
    expect((await cli(['install', 'cursor'])).code).toBe(1);
    expect(readFileSync(mcp, 'utf8')).toBe('{}');
  });

  it('keeps an existing login, including when verification fails, and never starts a second hub', async () => {
    const f = await agentFixture();
    try {
      const config = { url: f.hub.url, token: f.env.COMMS_TOKEN };
      saveConfig(config);
      const result = await cli(['init', '--agents', 'none']);
      expect(result.code).toBe(0);
      expect(result.text).toContain('ann');
      expect(result.text).not.toContain(config.token);
      expect(readConfigFile()).toEqual(config);
      expect((await cli(['local', 'start'])).code).toBe(2);
      saveConfig({ ...config, token: 'expired' });
      expect((await cli(['init', '--agents', 'none'])).code).toBe(1);
      expect(readConfigFile().token).toBe('expired');
      expect(existsSync(join(dir, 'local'))).toBe(false);
    } finally {
      await f.close();
    }
  });

  it('rejects invalid choices and incomplete team configuration before making changes', async () => {
    expect((await cli(['init', '--agents', 'fake'])).code).toBe(2);
    vi.stubEnv('COMMS_URL', 'https://hub.invalid');
    expect((await cli(['init', '--agents', 'none'])).code).toBe(1);
    expect(existsSync(dir)).toBe(false);
  });
});

it('fails the workspace check when no workspace is configured', async () => {
  const result = await cli(['doctor', '--json']);
  const report = JSON.parse(result.stdout);
  expect(result.code, result.text).toBe(1);
  expect(report.ok).toBe(false);
  expect(report.checks.find((check: { id: string }) => check.id === 'workspace')).toMatchObject({
    status: 'fail',
    fix: 'comms init, comms create <name> or comms join <invite>',
  });
});

it('detects desktop-only coding apps, requires a verified bundled Codex and leaves Chat opt-in', () => {
  const apps = join(home, 'Applications');
  const claude = join(apps, 'Claude.app', 'Contents');
  const codex = join(apps, 'ChatGPT.app', 'Contents', 'Resources', 'codex-cli', 'CodexCLI.app', 'Contents', 'MacOS');
  mkdirSync(claude, { recursive: true });
  mkdirSync(codex, { recursive: true });
  writeFileSync(join(claude, 'Info.plist'), '');
  writeFileSync(join(codex, 'codex'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  expect(executables.bundledCodex([apps], () => false)).toBeUndefined();
  expect(executables.bundledCodex([apps], () => true)).toBe(join(codex, 'codex'));
  expect(executables.onPath('codex', '.')).toBeUndefined();
  expect(detected([apps])).toEqual(['claude']);
  vi.spyOn(executables, 'bundledCodex').mockReturnValue(join(codex, 'codex'));
  expect(detected([apps])).toEqual(['claude', 'codex']);
});

it('detects Antigravity from its CLI or desktop app', () => {
  const apps = join(home, 'Applications');
  if (process.platform === 'darwin') {
    mkdirSync(join(apps, 'Antigravity.app', 'Contents'), { recursive: true });
    writeFileSync(join(apps, 'Antigravity.app', 'Contents', 'Info.plist'), '');
    expect(detected([apps])).toContain('antigravity');
    rmSync(join(apps, 'Antigravity.app'), { recursive: true, force: true });
  }
  writeFileSync(join(home, process.platform === 'win32' ? 'agy.exe' : 'agy'), '', { mode: 0o700 });
  expect(executables.antigravityInstalled([], process.env)).toBe(true);
  expect(detected([])).toContain('antigravity');
});

it('keeps Claude Desktop Chat user-only and preserves unrelated app and Code settings', async () => {
  const path = claudeDesktopFile();
  expect(path.startsWith(home)).toBe(true);
  const other = { preferences: { theme: 'dark' }, mcpServers: { comms: { command: 'custom' } } };
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify(other));
  const read = () => JSON.parse(readFileSync(path, 'utf8'));
  for (const args of [['--scope', 'project'], ['--allow-tools'], ['--channel'], ['--no-hooks']]) {
    expect((await cli(['install', 'claude-desktop', ...args])).code).toBe(2);
    expect(read()).toEqual(other);
  }
  const result = await cli(['install', 'claude-desktop']);
  expect(result.code, result.text).toBe(0);
  expect(read().mcpServers['comms-chat'].args.slice(1)).toEqual(['mcp', '--agent', 'claude-desktop']);
  expect((await integrations(process.env, home))['claude-desktop']).toMatchObject({ state: 'ours', scope: 'user' });
  expect(existsSync(join(home, '.claude.json'))).toBe(false);
  expect((await cli(['uninstall', 'claude-desktop'])).code).toBe(0);
  expect(read()).toEqual(other);
  for (const content of ['{', '', '{"mcpServers": []}', '{"mcpServers":{"comms-chat":{"command":"other"}}}']) {
    writeFileSync(path, content);
    expect((await cli(['install', 'claude-desktop'])).code).toBe(1);
    expect((await cli(['uninstall', 'claude-desktop'])).code).toBe(1);
    expect(readFileSync(path, 'utf8')).toBe(content);
  }
});
