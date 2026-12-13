/**
 * `comms install claude` and `comms uninstall claude`: registers the comms
 * MCP server with Claude Code and adds the hooks.
 *
 *  - scope "user" (default): every project. Server in Claude Code's user
 *    config, hooks in ~/.claude/settings.json.
 *  - scope "project": this directory only. Server in ./.mcp.json, hooks in
 *    ./.claude/settings.local.json.
 *
 * The server is registered through the `claude` CLI. The settings file is
 * edited in place: only comms' own hook entries are added or removed.
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MCP_SERVER_NAME } from '../../adapter.ts';
import { HOOK_EVENTS } from './hooks.ts';

export interface ClaudeInstallOptions {
  scope?: 'user' | 'project';
  /** Install the hooks too. Default true. */
  hooks?: boolean;
  /**
   * Also push messages into sessions as channel events, which wakes an idle
   * session. Default false: channels are a Claude Code research preview, need
   * a flag on every launch, and an organization can block them.
   */
  channel?: boolean;
  /**
   * Also add a permission rule that lets the agent use every comms tool
   * without asking, including sending. Default false: Claude Code then asks
   * its user before a message goes out (and in auto mode refuses a send the
   * user did not ask for). Turning this on is the person saying "my agent
   * may answer other sessions on its own".
   */
  allowTools?: boolean;
  /** Project directory for scope "project". Default: the current directory. */
  cwd?: string;
  /** Overrides ~/.claude. For tests. */
  claudeDir?: string;
  /** Overrides the root of the comms package. For tests. */
  packageRoot?: string;
  /** Overrides the node binary written into the commands. For tests. */
  node?: string;
  /** Runs the `claude` CLI. For tests. */
  runClaude?: (args: string[], cwd: string) => Promise<{ code: number; output: string }>;
}

/**
 * The node to put in the registered commands. The running binary's own path
 * often names an exact version (Homebrew, nvm) and breaks on the next
 * upgrade, so a PATH entry that resolves to the same binary is preferred.
 */
export function stableNodePath(env: Record<string, string | undefined> = process.env): string {
  let running: string;
  try {
    running = realpathSync(process.execPath);
  } catch {
    return process.execPath;
  }
  for (const dir of (env.PATH ?? '').split(delimiter).filter(Boolean)) {
    const candidate = join(dir, process.platform === 'win32' ? 'node.exe' : 'node');
    try {
      if (realpathSync(candidate) === running) return candidate;
    } catch {
      // Not there; try the next directory.
    }
  }
  return process.execPath;
}

/** Marks a hook command as ours, so it can be found again. */
const HOOK_MARKER = join('adapters', 'claude', 'hook-main.js');

const defaultRunClaude: NonNullable<ClaudeInstallOptions['runClaude']> = (args, cwd) =>
  new Promise((resolvePromise) => {
    execFile('claude', args, { cwd, encoding: 'utf8' }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 127) : 0;
      const missing = error && (error as NodeJS.ErrnoException).code === 'ENOENT';
      resolvePromise({ code, output: missing ? 'the `claude` command was not found on PATH' : `${stdout}${stderr}`.trim() });
    });
  });

function paths(options: ClaudeInstallOptions) {
  const root = options.packageRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  const scope = options.scope ?? 'user';
  const cwd = resolve(options.cwd ?? process.cwd());
  return {
    scope,
    cwd,
    node: options.node ?? stableNodePath(),
    cli: join(root, 'dist', 'cli', 'main.js'),
    hook: join(root, 'dist', HOOK_MARKER),
    settings:
      scope === 'user'
        ? join(options.claudeDir ?? join(homedir(), '.claude'), 'settings.json')
        : join(cwd, '.claude', 'settings.local.json'),
  };
}

type HookGroup = { matcher?: string; hooks?: { type?: string; command?: string; timeout?: number }[] };
type Settings = { hooks?: Record<string, HookGroup[]>; permissions?: { allow?: string[] } & Record<string, unknown> } & Record<
  string,
  unknown
>;

/** The permission rule that covers every tool of the comms MCP server. */
const ALLOW_RULE = `mcp__${MCP_SERVER_NAME}`;

/** Removes comms' permission rule. Returns true when it was there. */
function stripAllowRule(settings: Settings): boolean {
  const allow = settings.permissions?.allow;
  if (!Array.isArray(allow) || !allow.includes(ALLOW_RULE)) return false;
  const kept = allow.filter((rule) => rule !== ALLOW_RULE);
  if (kept.length > 0) settings.permissions!.allow = kept;
  else delete settings.permissions!.allow;
  if (Object.keys(settings.permissions!).length === 0) delete settings.permissions;
  return true;
}

function readSettings(path: string): Settings {
  if (!existsSync(path)) return {};
  const text = readFileSync(path, 'utf8');
  if (!text.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${path} is not valid JSON. Fix it, then run this again; nothing was changed.`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${path} does not hold a settings object. Nothing was changed.`);
  }
  return parsed as Settings;
}

function writeSettings(path: string, settings: Settings): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.comms-${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(settings, null, 2)}\n`);
  renameSync(temp, path);
}

const isOurs = (group: HookGroup): boolean => (group.hooks ?? []).some((h) => h.command?.includes(HOOK_MARKER));

/** Removes comms' hook entries, leaving everything else as it was. Returns how many were removed. */
function stripHooks(settings: Settings): number {
  let removed = 0;
  if (!settings.hooks || typeof settings.hooks !== 'object') return 0;
  for (const [event, groups] of Object.entries(settings.hooks)) {
    if (!Array.isArray(groups)) continue;
    const kept = groups.filter((g) => !isOurs(g));
    removed += groups.length - kept.length;
    if (kept.length > 0) settings.hooks[event] = kept;
    else delete settings.hooks[event];
  }
  if (Object.keys(settings.hooks).length === 0) delete settings.hooks;
  return removed;
}

const quote = (text: string) => `"${text.replace(/(["\\$`])/g, '\\$1')}"`;

export async function installClaude(options: ClaudeInstallOptions = {}): Promise<string[]> {
  const p = paths(options);
  const run = options.runClaude ?? defaultRunClaude;
  if (!existsSync(p.cli) || !existsSync(p.hook)) {
    throw new Error(`comms is not built: ${p.cli} is missing. Run \`npm run build\` in the comms directory first.`);
  }
  const wantsHooks = options.hooks !== false;
  const settings = wantsHooks || options.allowTools ? readSettings(p.settings) : null;
  const lines: string[] = [];

  // Replace an earlier registration, so the command always points at this copy of comms.
  await run(['mcp', 'remove', '--scope', p.scope, MCP_SERVER_NAME], p.cwd);
  const added = await run(
    [
      'mcp', 'add', '--scope', p.scope,
      ...(options.channel ? ['--env', 'COMMS_CLAUDE_CHANNEL=on'] : []),
      MCP_SERVER_NAME, '--', p.node, p.cli, 'mcp', '--agent', 'claude-code',
    ],
    p.cwd,
  );
  if (added.code !== 0) {
    throw new Error(`could not register the MCP server with Claude Code: ${added.output || `claude exited with ${added.code}`}`);
  }
  lines.push(
    p.scope === 'user'
      ? `Registered the ${MCP_SERVER_NAME} MCP server with Claude Code for every project.`
      : `Registered the ${MCP_SERVER_NAME} MCP server in ${join(p.cwd, '.mcp.json')}.`,
  );

  if (settings) {
    if (wantsHooks) {
      stripHooks(settings);
      settings.hooks ??= {};
      for (const event of HOOK_EVENTS) {
        (settings.hooks[event] ??= []).push({
          hooks: [{ type: 'command', command: `${quote(p.node)} ${quote(p.hook)} ${event}`, timeout: 5 }],
        });
      }
      lines.push(`Added hooks (${HOOK_EVENTS.join(', ')}) to ${p.settings}.`);
    }
    if (options.allowTools) {
      settings.permissions ??= {};
      const allow = Array.isArray(settings.permissions.allow) ? settings.permissions.allow : [];
      if (!allow.includes(ALLOW_RULE)) allow.push(ALLOW_RULE);
      settings.permissions.allow = allow;
      lines.push(`Allowed the comms tools without asking (rule "${ALLOW_RULE}" in ${p.settings}).`);
    }
    writeSettings(p.settings, settings);
  }
  if (!options.allowTools) {
    lines.push(
      'Claude Code will ask you before your agent sends a message. To let it answer other sessions on its own,',
      'run this install again with --allow-tools.',
    );
  }

  lines.push('New Claude Code sessions join the hub. In a running session, use /mcp to reconnect.');
  if (options.channel) {
    lines.push(
      'Channel push is on. It works only in sessions started with:',
      `  claude --dangerously-load-development-channels server:${MCP_SERVER_NAME}`,
      'If Claude Code says at startup that channels are blocked by your organization, run this install again',
      'without --channel: a blocked channel drops messages without an error.',
    );
  } else {
    lines.push(
      'A session sees its messages at its next prompt, tool call or end of turn. An idle session is not woken.',
      'To wake idle sessions too, see `--channel` in the README.',
    );
  }
  return lines;
}

export async function uninstallClaude(options: ClaudeInstallOptions = {}): Promise<string[]> {
  const p = paths(options);
  const run = options.runClaude ?? defaultRunClaude;
  const lines: string[] = [];

  const removed = await run(['mcp', 'remove', '--scope', p.scope, MCP_SERVER_NAME], p.cwd);
  lines.push(
    removed.code === 0
      ? `Removed the ${MCP_SERVER_NAME} MCP server from Claude Code.`
      : `No ${MCP_SERVER_NAME} MCP server was registered at ${p.scope} scope.`,
  );

  if (existsSync(p.settings)) {
    const settings = readSettings(p.settings);
    const hooks = stripHooks(settings);
    const rule = stripAllowRule(settings);
    if (hooks > 0 || rule) {
      writeSettings(p.settings, settings);
      if (hooks > 0) lines.push(`Removed the comms hooks from ${p.settings}.`);
      if (rule) lines.push(`Removed the comms permission rule from ${p.settings}.`);
    }
  }
  return lines;
}
