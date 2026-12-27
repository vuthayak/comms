/**
 * Whether each agent has comms connected, read from the agents' own files.
 * Nothing here starts a server or changes a file.
 */
import { lstatSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { ownExecutableEntry } from '../runtime.ts';
import { CHAT_SERVER } from '../adapter.ts';
import { antigravityHookPath, hasAntigravityHook } from '../adapters/antigravity/install.ts';
import type { AgentName } from './agents.ts';
import { claudeDesktopFile, hasCursorHook } from './stdio.ts';

export type IntegrationState = 'ours' | 'other' | 'none' | 'error';

export interface Integration {
  /** ours: made by the comms installer. other: someone else's server named comms; leave it alone. */
  state: IntegrationState;
  scope: 'user' | 'project' | null;
  file: string | null;
  error?: string;
  /** Older Cursor installs have the server only. They need the identity hook. */
  needsHook?: boolean;
}

type Env = Record<string, string | undefined>;

function readOptional(path: string): string | null {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw new Error('not a regular file: ' + path);
  return readFileSync(path, 'utf8');
}

const builtByComms = (args: unknown, agent: string): boolean =>
  Array.isArray(args) && args.some((a) => typeof a === 'string' && a.endsWith(join('dist', 'cli', 'main.js'))) &&
  args.includes('mcp') && args.includes(agent);

type DetectedState = IntegrationState | 'needsHook';

function jsonServers(path: string, agent: string, name = 'comms'): DetectedState {
  const text = readOptional(path);
  if (text === null) return 'none';
  let entry: unknown;
  try {
    const settings = JSON.parse(text);
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error();
    const servers = settings.mcpServers;
    if (servers !== undefined && (!servers || typeof servers !== 'object' || Array.isArray(servers))) throw new Error();
    entry = (servers as Record<string, unknown> | undefined)?.[name];
  } catch {
    throw new Error('invalid JSON in ' + path);
  }
  if (entry === undefined) return 'none';
  const { command, args } = (entry ?? {}) as { command?: unknown; args?: unknown };
  if (ownExecutableEntry(entry, agent)) {
    if (agent === 'cursor' && !hasCursorHook(dirname(path), process.execPath, process.execPath)) return 'needsHook';
    if (agent === 'antigravity' && !hasAntigravityHook(dirname(path), process.execPath, process.execPath)) return 'needsHook';
    return 'ours';
  }
  if (!builtByComms(args, agent)) return 'other';
  if (agent === 'cursor') {
    if (typeof command !== 'string' || !Array.isArray(args) || typeof args[0] !== 'string' ||
      args.length !== 4 || args[1] !== 'mcp' || args[2] !== '--agent' || args[3] !== agent) return 'other';
    if (!hasCursorHook(dirname(path), args[0], command)) return 'needsHook';
  }
  if (agent === 'antigravity') {
    if (typeof command !== 'string' || !Array.isArray(args) || typeof args[0] !== 'string' ||
      args.length !== 4 || args[1] !== 'mcp' || args[2] !== '--agent' || args[3] !== agent) return 'other';
    if (!hasAntigravityHook(dirname(path), command, antigravityHookPath(args[0]))) return 'needsHook';
  }
  return 'ours';
}

/** The comms installer wraps its Codex table in managed markers. */
function codexToml(path: string): IntegrationState {
  const text = readOptional(path);
  if (text === null) return 'none';
  const managed = /# >>> comms managed [a-f0-9]{24}\n\[mcp_servers\.comms\]\n/.test(text);
  const outside = text.replace(/# >>> comms managed [a-f0-9]{24}\n[\s\S]*?# <<< comms managed\n/g, '');
  if (/^\s*\[mcp_servers\.comms\]/m.test(outside) || /^\s*\[mcp_servers\]/m.test(outside) && /^\s*comms\s*=/m.test(outside)) return 'other';
  return managed ? 'ours' : 'none';
}

function check(agent: AgentName, candidates: { scope: 'user' | 'project'; file: string }[],
  read: (file: string) => DetectedState): Integration {
  let found: Integration = { state: 'none', scope: null, file: null };
  for (const { scope, file } of candidates) {
    try {
      const state = read(file);
      // A foreign entry anywhere matters most; then ours; then nothing.
      if (state === 'other') return { state, scope, file };
      if ((state === 'ours' || state === 'needsHook') && found.state !== 'ours') {
        found = { state: 'ours', scope, file, ...(state === 'needsHook' && { needsHook: true }) };
      }
    } catch (error) {
      return { state: 'error', scope, file, error: agent + ': ' + (error as Error).message };
    }
  }
  return found;
}

export async function integrations(env: Env = process.env, cwd = process.cwd()): Promise<Record<AgentName, Integration>> {
  const home = env.HOME || homedir();
  const { claudeServersFile } = await import('../adapters/claude/install.ts');
  const claudeScopes = (['user', 'project'] as const).map((scope) => ({ scope, file: claudeServersFile({ scope, cwd, env }) }));
  const codexHome = env.CODEX_HOME || join(home, '.codex');
  const project = resolve(cwd);
  const codex: { scope: 'user' | 'project'; file: string }[] = [{ scope: 'user', file: join(codexHome, 'config.toml') }];
  // Don't read the same file twice when run from the home directory.
  if (!join(project, '.codex').startsWith(codexHome + sep) && join(project, '.codex') !== codexHome) {
    codex.push({ scope: 'project', file: join(project, '.codex', 'config.toml') });
  }
  const cursor: { scope: 'user' | 'project'; file: string }[] = [{ scope: 'user', file: join(home, '.cursor', 'mcp.json') }];
  if (project !== home) cursor.push({ scope: 'project', file: join(project, '.cursor', 'mcp.json') });
  const antigravity: { scope: 'user' | 'project'; file: string }[] = [
    { scope: 'user', file: join(home, '.gemini', 'config', 'mcp_config.json') },
  ];
  if (project !== home) antigravity.push({ scope: 'project', file: join(project, '.agents', 'mcp_config.json') });
  return {
    claude: check('claude', claudeScopes, (file) => jsonServers(file, 'claude-code')),
    'claude-desktop': check('claude-desktop', [{ scope: 'user', file: claudeDesktopFile(env) }],
      file => jsonServers(file, 'claude-desktop', CHAT_SERVER)),
    codex: check('codex', codex, codexToml),
    antigravity: check('antigravity', antigravity, file => jsonServers(file, 'antigravity')),
    cursor: check('cursor', cursor, file => jsonServers(file, 'cursor')),
  };
}
