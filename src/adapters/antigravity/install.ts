import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { MCP_SERVER_NAME } from '../../adapter.ts';
import { checkInstallPath, installedArgs, ownExecutableEntry, stableNodePath, standalone } from '../../runtime.ts';
import { ANTIGRAVITY_MATCHER } from './index.ts';
import { ANTIGRAVITY_HOOK_EVENTS } from './hooks.ts';

export interface AntigravityInstallOptions {
  scope?: 'user' | 'project';
  cwd?: string;
  env?: Record<string, string | undefined>;
  packageRoot?: string;
  /** Overrides the node binary written into commands. For tests. */
  node?: string;
  /** Init leaves an existing installation intact. */
  preserveExisting?: boolean;
}

type JsonObject = Record<string, unknown>;

function record(value: unknown): value is JsonObject {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function quoteArg(value: string): string {
  if (/[\r\n\0]/.test(value)) throw new Error('Unsafe path in Antigravity hook command.');
  if (process.platform !== 'win32') return "'" + value.replaceAll("'", "'\\''") + "'";
  if (/["%!]/.test(value)) throw new Error('Unsafe path in Antigravity hook command.');
  return '"' + value + '"';
}

function paths(options: AntigravityInstallOptions) {
  const env = options.env ?? process.env;
  const home = env.HOME || homedir();
  const scope = options.scope ?? 'user';
  const cwd = resolve(options.cwd ?? process.cwd());
  const root = options.packageRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  const dir = scope === 'user' ? join(home, '.gemini', 'config') : join(cwd, '.agents');
  return {
    scope,
    cwd,
    dir,
    node: standalone ? process.execPath : options.node ?? stableNodePath(env),
    cli: standalone ? process.execPath : join(root, 'dist', 'cli', 'main.js'),
    hook: standalone ? process.execPath : join(root, 'dist', 'adapters', 'antigravity', 'hook-main.js'),
    mcp: join(dir, 'mcp_config.json'),
    hooks: join(dir, 'hooks.json'),
  };
}

/** Where Antigravity keeps its global or project MCP server configuration. */
export function antigravityConfigFile(options: AntigravityInstallOptions = {}): string {
  return paths(options).mcp;
}

/** Where Antigravity keeps its global or project hooks. */
export function antigravityHooksFile(options: AntigravityInstallOptions = {}): string {
  return paths(options).hooks;
}

/** The hook helper path for a source-build CLI entry. */
export function antigravityHookPath(cli: string): string {
  return join(dirname(cli), '..', 'adapters', 'antigravity', 'hook-main.js');
}

function mcpEntry(p: ReturnType<typeof paths>) {
  return { command: p.node, args: installedArgs(p.cli, ['mcp', '--agent', 'antigravity']), disabled: false };
}

function hookCommands(node: string, hook: string) {
  const command = (event: string) => hook === node
    ? `${quoteArg(node)} hook antigravity ${event}`
    : `${quoteArg(node)} ${quoteArg(hook)} ${event}`;
  return {
    SessionStart: command('SessionStart'),
    PreInvocation: command('PreInvocation'),
    PreToolUse: command('PreToolUse'),
  };
}

function hookEntry(node: string, hook: string) {
  const commands = hookCommands(node, hook);
  return {
    SessionStart: [{ type: 'command', command: commands.SessionStart, timeout: 3 }],
    PreInvocation: [{ type: 'command', command: commands.PreInvocation, timeout: 3 }],
    PreToolUse: [{
      matcher: ANTIGRAVITY_MATCHER,
      hooks: [{ type: 'command', command: commands.PreToolUse, timeout: 3 }],
    }],
  };
}

function isOurMcpEntry(entry: unknown): boolean {
  if (ownExecutableEntry(entry, 'antigravity')) return true;
  if (!record(entry)) return false;
  const args = entry.args;
  return Array.isArray(args) && args.some((a) => typeof a === 'string' && a.endsWith(join('dist', 'cli', 'main.js'))) &&
    args.includes('mcp') && args.includes('antigravity');
}

function commandsIn(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) for (const item of value) commandsIn(item, out);
  else if (record(value)) {
    if (typeof value.command === 'string') out.push(value.command);
    for (const [key, child] of Object.entries(value)) if (key !== 'command') commandsIn(child, out);
  }
  return out;
}

function typesIn(value: unknown, out: unknown[] = []): unknown[] {
  if (Array.isArray(value)) for (const item of value) typesIn(item, out);
  else if (record(value)) {
    if ('type' in value) out.push(value.type);
    for (const child of Object.values(value)) typesIn(child, out);
  }
  return out;
}

/** Our hook definition, including one written by an earlier installation. */
function isOurHookEntry(entry: unknown, node: string, hook: string): boolean {
  if (isDeepStrictEqual(entry, hookEntry(node, hook))) return true;
  if (!record(entry)) return false;
  if (entry.enabled !== undefined && typeof entry.enabled !== 'boolean') return false;
  if (Object.keys(entry).some((key) => key !== 'enabled' && !ANTIGRAVITY_HOOK_EVENTS.includes(key as typeof ANTIGRAVITY_HOOK_EVENTS[number]))) {
    return false;
  }
  if (typesIn(entry).some((type) => type !== undefined && type !== 'command')) return false;
  const commands = commandsIn(entry);
  return commands.length > 0 && commands.every((command) =>
    command.includes(join('adapters', 'antigravity', 'hook-main.js')) ||
    command.includes('adapters/antigravity/hook-main.js') ||
    /\bhook antigravity (?:SessionStart|PreInvocation|PreToolUse)\b/.test(command));
}

/** Whether the exact Antigravity hook we would install is present. */
export function hasAntigravityHook(dir: string, node: string, hook: string): boolean {
  const file = readJson(join(dir, 'hooks.json'));
  const hooks = file.data.hooks;
  if (hooks !== undefined && !record(hooks)) {
    throw new Error('Invalid Antigravity hook settings in ' + file.path + '.');
  }
  return record(hooks) && isDeepStrictEqual(hooks[MCP_SERVER_NAME], hookEntry(node, hook));
}

interface Snapshot {
  path: string;
  original: string | null;
  data: JsonObject;
  mode: number;
}

function readJson(path: string): Snapshot {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return { path, original: null, data: {}, mode: 0o600 };
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('Refusing to replace a non-regular file at ' + path);
  const original = readFileSync(path, 'utf8');
  let data: unknown = {};
  if (original.trim()) {
    try {
      data = JSON.parse(original);
    } catch {
      throw new Error('Invalid JSON in ' + path + '. Left it unchanged.');
    }
  }
  if (!record(data)) throw new Error('Invalid settings in ' + path + '. Left them unchanged.');
  return { path, original, data, mode: stat.mode & 0o777 };
}

function replaceFile(path: string, original: string | null, next: string | null, mode: number): void {
  const temp = path + '.' + randomUUID() + '.tmp';
  try {
    if (next !== null) writeFileSync(temp, next, { flag: 'wx', mode });
    const stat = lstatSync(path, { throwIfNoEntry: false });
    const current = stat?.isFile() ? readFileSync(path, 'utf8') : null;
    if (current !== original) throw new Error('Antigravity settings changed during installation. Please retry.');
    if (next === null) rmSync(path, { force: true });
    else renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

interface Change {
  path: string;
  original: string | null;
  next: string | null;
  mode: number;
}

/** For tests: runs before each file replacement. */
export const antigravityInstallTesting: { beforeReplace?: (path: string, index: number) => void } = {};

function applyChanges(dir: string, changes: Change[]): void {
  if (!changes.length) return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const written: Change[] = [];
  try {
    for (const change of changes) {
      antigravityInstallTesting.beforeReplace?.(change.path, written.length);
      replaceFile(change.path, change.original, change.next, change.mode);
      written.push(change);
    }
  } catch (error) {
    for (const change of written.reverse()) {
      replaceFile(change.path, change.next, change.original, change.mode);
    }
    throw error;
  }
}

export async function installAntigravity(options: AntigravityInstallOptions = {}): Promise<string[]> {
  if (standalone) checkInstallPath();
  const p = paths(options);
  if (!standalone && (!existsBuild(p.cli) || !existsBuild(p.hook))) {
    throw new Error(`comms is not built: ${p.cli} or ${p.hook} is missing. Run \`npm run build\` in the comms directory first.`);
  }
  const mcp = readJson(p.mcp);
  const serversValue = mcp.data.mcpServers;
  if (serversValue !== undefined && !record(serversValue)) {
    throw new Error('Invalid Antigravity MCP settings in ' + p.mcp + '. Left them unchanged.');
  }
  const servers = { ...(serversValue as JsonObject | undefined) };
  const currentServer = servers[MCP_SERVER_NAME];
  if (currentServer !== undefined && !isOurMcpEntry(currentServer)) {
    throw new Error('Antigravity already has a different ' + MCP_SERVER_NAME + ' server in ' + p.mcp + '. Left it unchanged.');
  }

  const hooksFile = readJson(p.hooks);
  const hooksValue = hooksFile.data.hooks;
  if (hooksValue !== undefined && !record(hooksValue)) {
    throw new Error('Invalid Antigravity hook settings in ' + p.hooks + '. Left them unchanged.');
  }
  const hooks = { ...(hooksValue as JsonObject | undefined) };
  const currentHook = hooks[MCP_SERVER_NAME];
  if (currentHook !== undefined && !isOurHookEntry(currentHook, p.node, p.hook)) {
    throw new Error('Antigravity already has a different hook named ' + MCP_SERVER_NAME + ' in ' + p.hooks + '. Left it unchanged.');
  }
  if (options.preserveExisting && currentServer !== undefined && currentHook !== undefined) {
    return [`comms is already set up for Antigravity at ${p.scope} scope (${p.mcp}). Left it unchanged.`];
  }

  const nextServer = mcpEntry(p);
  servers[MCP_SERVER_NAME] = nextServer;
  mcp.data.mcpServers = servers;
  const nextMcp = JSON.stringify(mcp.data, null, 2) + '\n';

  const nextHook = hookEntry(p.node, p.hook);
  hooks[MCP_SERVER_NAME] = nextHook;
  hooksFile.data.hooks = hooks;
  const nextHooks = JSON.stringify(hooksFile.data, null, 2) + '\n';

  const changes: Change[] = [];
  if (nextMcp !== mcp.original) changes.push({ path: p.mcp, original: mcp.original, next: nextMcp, mode: mcp.mode });
  if (nextHooks !== hooksFile.original) changes.push({ path: p.hooks, original: hooksFile.original, next: nextHooks, mode: hooksFile.mode });
  if (!changes.length) {
    return ['Antigravity settings in ' + p.dir + ' are already up to date.'];
  }
  applyChanges(p.dir, changes);
  return [
    p.scope === 'user'
      ? `Registered the ${MCP_SERVER_NAME} MCP server with Antigravity for every project: the CLI, desktop app and IDE.`
      : `Registered the ${MCP_SERVER_NAME} MCP server in ${p.mcp}.`,
    `Added hooks (${ANTIGRAVITY_HOOK_EVENTS.join(', ')}) to ${p.hooks}.`,
    'Antigravity keeps its own tool approval policy. Sending a message may require your approval.',
    'Restart Antigravity and start a new conversation.',
  ];
}

export async function uninstallAntigravity(options: AntigravityInstallOptions = {}): Promise<string[]> {
  const p = paths(options);
  const lines: string[] = [];
  const changes: Change[] = [];

  const mcp = readJson(p.mcp);
  const serversValue = mcp.data.mcpServers;
  if (serversValue !== undefined && !record(serversValue)) {
    throw new Error('Invalid Antigravity MCP settings in ' + p.mcp + '. Left them unchanged.');
  }
  const servers = { ...(serversValue as JsonObject | undefined) };
  const currentServer = servers[MCP_SERVER_NAME];
  if (currentServer === undefined) {
    lines.push(`No ${MCP_SERVER_NAME} MCP server was registered in ${p.mcp}.`);
  } else if (isOurMcpEntry(currentServer)) {
    delete servers[MCP_SERVER_NAME];
    if (Object.keys(servers).length) mcp.data.mcpServers = servers;
    else delete mcp.data.mcpServers;
    const next = Object.keys(mcp.data).length ? JSON.stringify(mcp.data, null, 2) + '\n' : null;
    if (next !== mcp.original) changes.push({ path: p.mcp, original: mcp.original, next, mode: mcp.mode });
    lines.push(`Removed the ${MCP_SERVER_NAME} MCP server from Antigravity.`);
  } else {
    lines.push(`Left the MCP server named ${MCP_SERVER_NAME} in ${p.mcp} alone: it is not one comms installed.`);
  }

  const hooksFile = readJson(p.hooks);
  const hooksValue = hooksFile.data.hooks;
  if (hooksValue !== undefined && !record(hooksValue)) {
    throw new Error('Invalid Antigravity hook settings in ' + p.hooks + '. Left them unchanged.');
  }
  const hooks = { ...(hooksValue as JsonObject | undefined) };
  const currentHook = hooks[MCP_SERVER_NAME];
  if (currentHook !== undefined) {
    if (isOurHookEntry(currentHook, p.node, p.hook)) {
      delete hooks[MCP_SERVER_NAME];
      if (Object.keys(hooks).length) hooksFile.data.hooks = hooks;
      else delete hooksFile.data.hooks;
      const next = Object.keys(hooksFile.data).length ? JSON.stringify(hooksFile.data, null, 2) + '\n' : null;
      if (next !== hooksFile.original) changes.push({ path: p.hooks, original: hooksFile.original, next, mode: hooksFile.mode });
      lines.push(`Removed the comms hooks from ${p.hooks}.`);
    } else {
      lines.push(`Left the hook named ${MCP_SERVER_NAME} in ${p.hooks} alone: it is not one comms installed.`);
    }
  }

  if (!changes.length && lines.every((line) => line.startsWith('Left ') || line.startsWith('No '))) {
    return lines.length ? lines : [`No managed comms installation in ${p.dir}.`];
  }
  applyChanges(p.dir, changes);
  return lines;
}

function existsBuild(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}
