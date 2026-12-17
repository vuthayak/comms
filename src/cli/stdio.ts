import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { builtCli } from '../adapters/codex/install.ts';
import { CURSOR_MATCHER, OLD_CURSOR_MATCHER } from '../adapters/cursor/index.ts';
import { checkInstallPath, installedArgs, standalone } from '../runtime.ts';
import { CHAT_SERVER } from '../adapter.ts';

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function claudeDesktopFile(env: Record<string, string | undefined> = process.env): string {
  const home = env.HOME || homedir();
  const root = process.platform === 'win32' ? (env.APPDATA && isAbsolute(env.APPDATA) ? env.APPDATA : join(home, 'AppData', 'Roaming'))
    : process.platform === 'darwin' ? join(home, 'Library', 'Application Support')
    : env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : join(home, '.config');
  if (!isAbsolute(root)) throw new Error('Claude Desktop needs an absolute settings directory.');
  return join(root, 'Claude', 'claude_desktop_config.json');
}

function read(path: string): string | null {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw new Error('Refusing to replace a non-regular file at ' + path);
  return readFileSync(path, 'utf8');
}

function settingsFile(path: string) {
  const original = read(path);
  let data: unknown;
  try { data = JSON.parse(original ?? '{}'); } catch { throw new Error('Invalid JSON in ' + path + '. Left it unchanged.'); }
  if (!object(data)) throw new Error('Invalid settings in ' + path + '. Left them unchanged.');
  return { path, original, data };
}

function replace(path: string, original: string | null, next: string | null) {
  const temp = path + '.' + randomUUID() + '.tmp';
  try {
    if (next !== null) writeFileSync(temp, next, { flag: 'wx', mode: 0o600 });
    if (read(path) !== original) throw new Error('Settings changed during installation. Please retry.');
    if (next === null) rmSync(path);
    else renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

function quote(value: string): string {
  if (/[\r\n\0]/.test(value)) throw new Error('Unsafe path in Cursor hook command.');
  if (process.platform !== 'win32') return "'" + value.replaceAll("'", "'\\''") + "'";
  if (/["%!]/.test(value)) throw new Error('Unsafe path in Cursor hook command.');
  return '"' + value + '"';
}

function cursorHooks(dir: string, cli: string, node: string) {
  const file = settingsFile(join(dir, 'hooks.json'));
  const { version, hooks = {} } = file.data;
  if ((version !== undefined && version !== 1) || !object(hooks) ||
    (hooks.preToolUse !== undefined && !Array.isArray(hooks.preToolUse))) {
    throw new Error('Invalid Cursor hook settings in ' + file.path + '. Left them unchanged.');
  }
  const command = standalone && cli === process.execPath ? quote(node) + ' hook cursor'
    : quote(node) + ' ' + quote(join(dirname(cli), '../adapters/cursor/hook-main.js'));
  const entry = { command, matcher: CURSOR_MATCHER };
  const list: unknown[] = Array.isArray(hooks.preToolUse) ? hooks.preToolUse : [];
  const ours = (hook: unknown) => isDeepStrictEqual(hook, entry);
  const previous = (hook: unknown) => isDeepStrictEqual(hook, { command, matcher: OLD_CURSOR_MATCHER });
  if (list.some(h => object(h) && h.command === command && !ours(h) && !previous(h))) {
    throw new Error('The comms hook was edited in ' + file.path + '. Review it before continuing.');
  }
  const installed = list.some(ours);
  return { ...file, installed, edit(install: boolean) {
    if (install === installed && !list.some(previous)) return false;
    const rest = list.filter(h => !ours(h) && !previous(h));
    if (install) {
      file.data.version = 1;
      hooks.preToolUse = [...rest, entry];
    } else {
      if (rest.length) hooks.preToolUse = rest;
      else delete hooks.preToolUse;
    }
    file.data.hooks = hooks;
    return true;
  } };
}

export function hasCursorHook(dir: string, cli: string, node: string): boolean {
  return cursorHooks(dir, cli, node).installed;
}

/** Check both files before writing either. A concurrent edit must never be overwritten on rollback. */
export function configureStdio(agent: 'cursor' | 'claude-desktop', install: boolean, scope: 'user' | 'project' = 'user'): string[] {
  if (standalone && install) checkInstallPath();
  const chat = agent === 'claude-desktop';
  if (chat && scope !== 'user') throw new Error('Claude Desktop Chat only supports user settings.');
  const title = chat ? 'Claude Desktop' : 'Cursor';
  const name = chat ? CHAT_SERVER : 'comms';
  const path = chat ? claudeDesktopFile() : join(scope === 'user' ? homedir() : process.cwd(), '.cursor', 'mcp.json');
  const dir = dirname(path);
  const mcp = settingsFile(path);
  const { mcpServers: servers = {} } = mcp.data;
  if (!object(servers)) throw new Error('Invalid ' + title + ' settings in ' + path + '. Left them unchanged.');
  const cli = builtCli();
  const entry = { command: process.execPath, args: installedArgs(cli, ['mcp', '--agent', agent]) };
  if (servers[name] !== undefined && !isDeepStrictEqual(servers[name], entry)) {
    throw new Error(title + ' already has a different ' + name + ' entry in ' + path + '. Left it unchanged.');
  }
  const changes = [];
  if (!chat) {
    const hooks = cursorHooks(dir, cli, process.execPath);
    if (hooks.edit(install)) changes.push(hooks);
  }
  if (install !== (servers[name] !== undefined)) {
    if (install) servers[name] = entry;
    else delete servers[name];
    mcp.data.mcpServers = servers;
    changes.push(mcp);
  }
  if (!changes.length) return [title + ' settings in ' + dir + ' are already up to date.'];
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const written = [];
  try {
    for (const file of changes) {
      const next = JSON.stringify(file.data, null, 2) + '\n';
      replace(file.path, file.original, next);
      written.push({ ...file, next });
    }
  } catch (error) {
    for (const file of written.reverse()) replace(file.path, file.next, file.original);
    throw error;
  }
  return [(install ? 'Registered ' : 'Removed ') + name + ' in ' + changes.map(f => f.path).join(' and ') + '. Quit and reopen ' + title + ' to reload MCP.',
    ...(chat && install ? ['Ask Claude in Chat to use comms. For the Code tab and terminal, run comms install claude.'] : []),
    ...(!chat && install ? ['Enable comms in Cursor → Customize → MCPs. Its preToolUse hook gives each chat its own inbox on first use.'] : [])];
}
