/**
 * `comms install claude` and `comms uninstall claude`: registers the comms
 * MCP server with Claude Code and adds the hooks.
 *
 *  - scope "user" (default): every project. Server in Claude Code's user
 *    config, hooks in ~/.claude/settings.json ($CLAUDE_CONFIG_DIR when set).
 *  - scope "project": this directory only. Server in ./.mcp.json, hooks in
 *    ./.claude/settings.local.json.
 *
 * The same user-scope files serve Claude Code in a terminal and the Code tab
 * of the Claude desktop app, which runs its own copy of Claude Code with the
 * user's settings and MCP servers.
 *
 * The server is registered through Claude Code itself: `claude` on PATH, else
 * the desktop app's signed copy (see executable.ts). On a machine with
 * neither, comms writes its one entry into the servers file directly, keeping
 * everything else in it. The settings file is edited in place: only comms'
 * own hook entries are added or removed.
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkInstallPath, installedArgs, ownExecutableEntry, standalone } from '../../runtime.ts';
import { MCP_SERVER_NAME } from '../../adapter.ts';
import { findClaude, quietClaudeEnv, type ClaudeExecutable } from './executable.ts';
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
  /** Overrides Claude Code's config directory: $CLAUDE_CONFIG_DIR, else ~/.claude. For tests. */
  claudeDir?: string;
  /** Where CLAUDE_CONFIG_DIR is read from. Default process.env. */
  env?: Record<string, string | undefined>;
  /** Overrides the root of the comms package. For tests. */
  packageRoot?: string;
  /** Overrides the node binary written into the commands. For tests. */
  node?: string;
  /**
   * Leave an existing comms installation exactly as it is, for `comms init`:
   * re-running it must not undo --no-hooks, --channel or a permission choice.
   */
  preserveExisting?: boolean;
  /** Runs the `claude` CLI. For tests. */
  runClaude?: (args: string[], cwd: string) => Promise<{ code: number; output: string }>;
  /** Finds Claude Code when runClaude is not given. Default: findClaude. For tests. */
  locateClaude?: () => ClaudeExecutable | undefined;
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
  // A relative PATH entry would resolve against whatever directory Claude Code starts in.
  for (const dir of (env.PATH ?? '').split(delimiter).filter((d) => d && isAbsolute(d))) {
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

type RunClaude = NonNullable<ClaudeInstallOptions['runClaude']>;

function runWith(claude: ClaudeExecutable, env: Record<string, string | undefined>): RunClaude {
  // The desktop app's copy is run outside the app only to edit its config: no updates, no traffic.
  const childEnv = claude.source === 'desktop' ? quietClaudeEnv(env) : env;
  return (args, cwd) =>
    new Promise((resolvePromise) => {
      execFile(claude.path, args, { cwd, env: childEnv as NodeJS.ProcessEnv, encoding: 'utf8', timeout: 60_000 }, (error, stdout, stderr) => {
        const code = error ? (typeof error.code === 'number' ? error.code : 127) : 0;
        const missing = error && (error as NodeJS.ErrnoException).code === 'ENOENT';
        resolvePromise({ code, output: missing ? `${claude.path} was not found` : `${stdout}${stderr}`.trim() });
      });
    });
}

/** How to reach Claude Code: a runner, or null to edit the servers file directly. */
function claudeRunner(options: ClaudeInstallOptions): { run: RunClaude; desktop: boolean } | null {
  if (options.runClaude) return { run: options.runClaude, desktop: false };
  const env = options.env ?? process.env;
  const claude = options.locateClaude ? options.locateClaude() : findClaude({ env });
  if (!claude) return null;
  return { run: runWith(claude, env), desktop: claude.source === 'desktop' };
}

function paths(options: ClaudeInstallOptions) {
  const root = options.packageRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  const scope = options.scope ?? 'user';
  const cwd = resolve(options.cwd ?? process.cwd());
  const env = options.env ?? process.env;
  const configDir = options.claudeDir ?? env.CLAUDE_CONFIG_DIR;
  // Claude Code finds its files from $HOME, so the files changed follow the environment given.
  const home = env.HOME || homedir();
  return {
    scope,
    cwd,
    node: standalone ? process.execPath : options.node ?? stableNodePath(),
    cli: standalone ? process.execPath : join(root, 'dist', 'cli', 'main.js'),
    hook: standalone ? process.execPath : join(root, 'dist', HOOK_MARKER),
    settings:
      scope === 'user'
        ? join(configDir ?? join(home, '.claude'), 'settings.json')
        : join(cwd, '.claude', 'settings.local.json'),
    /** Where Claude Code keeps the MCP registration for this scope. */
    servers: scope === 'user' ? (configDir ? join(configDir, '.claude.json') : join(home, '.claude.json')) : join(cwd, '.mcp.json'),
  };
}

/** Whose comms server Claude Code has at this scope, without changing anything. Throws when the file is unreadable. */
export function claudeRegistration(options: ClaudeInstallOptions = {}): { state: 'ours' | 'other' | 'none'; file: string } {
  const file = claudeServersFile(options);
  return { state: registration(file), file };
}

/** Where Claude Code keeps the MCP registration for a scope. */
export function claudeServersFile(options: ClaudeInstallOptions = {}): string {
  return paths({ ...options, node: options.node ?? 'node' }).servers;
}

/**
 * The registration named comms at this scope, if any: 'ours', 'other' (a
 * different server someone else named comms) or 'none'. Read from Claude
 * Code's own files, because `claude mcp get` starts the server to check it.
 */
function registration(serversFile: string): 'ours' | 'other' | 'none' {
  let text: string;
  try {
    text = readFileSync(serversFile, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'none';
    throw new Error(`could not read ${serversFile} to check for an existing comms server: ${(error as Error).message}. Nothing was changed.`);
  }
  let entry: unknown;
  try {
    const servers = (JSON.parse(text) as { mcpServers?: unknown }).mcpServers;
    entry = servers && typeof servers === 'object' ? (servers as Record<string, unknown>)[MCP_SERVER_NAME] : undefined;
  } catch {
    // Unsure whose server it is, so touch nothing.
    throw new Error(`${serversFile} is not valid JSON, so comms cannot tell whose "${MCP_SERVER_NAME}" server is there. Nothing was changed.`);
  }
  if (entry === undefined) return 'none';
  return isOurEntry(entry) ? 'ours' : 'other';
}

/** Whether a registered server is one comms installed for Claude Code. */
function isOurEntry(entry: unknown): boolean {
  if (ownExecutableEntry(entry, 'claude-code')) return true;
  const args = entry && typeof entry === 'object' ? (entry as { args?: unknown }).args : undefined;
  return Array.isArray(args) && args.some((a) => typeof a === 'string' && a.endsWith(join('dist', 'cli', 'main.js')))
    && args.includes('mcp') && args.includes('claude-code');
}

/** The entry Claude Code itself writes for `claude mcp add`. */
function serverEntry(p: ReturnType<typeof paths>, channel: boolean) {
  return {
    type: 'stdio',
    command: p.node,
    args: installedArgs(p.cli, ['mcp', '--agent', 'claude-code']),
    env: channel ? { COMMS_CLAUDE_CHANNEL: 'on' } : {},
  };
}

/**
 * Reads a servers file for the direct write: its exact text, or null when
 * there is none. Only a plain file is edited: a symlink could point anywhere,
 * and any read error other than "not there" stops the install.
 */
function readServersSnapshot(file: string): { text: string; mode: number } | null {
  let stat;
  try {
    stat = lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`could not check ${file}: ${(error as Error).message}. Nothing was changed.`);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`${file} is not a plain file (a symlink or something else), so comms will not edit it. Nothing was changed.`);
  }
  try {
    return { text: readFileSync(file, 'utf8'), mode: stat.mode & 0o777 };
  } catch (error) {
    throw new Error(`could not read ${file}: ${(error as Error).message}. Nothing was changed.`);
  }
}

/** For tests: runs between preparing the new file and swapping it in. */
export const serversFileTesting: { beforeSwap?: (file: string, attempt: number) => void } = {};

/**
 * Sets or removes comms' entry in a servers file without Claude Code, keeping
 * every other key as it was. The file is replaced atomically, with its
 * permissions kept, and only if nobody changed it while comms was working:
 * Claude Code rewrites ~/.claude.json as it runs. Each attempt checks, in the
 * very text it replaces, that any comms entry there is still comms' own.
 * Returns false when there was nothing to remove.
 */
export function editServersFile(file: string, entry: object | undefined): boolean {
  for (let attempt = 0; attempt < 5; attempt++) {
    const snapshot = readServersSnapshot(file);
    const before = snapshot?.text ?? null;
    let config: Record<string, unknown> = {};
    if (before !== null && before.trim()) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(before);
      } catch {
        throw new Error(`${file} is not valid JSON. Fix it, then run this again; nothing was changed.`);
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error(`${file} does not hold a settings object. Nothing was changed.`);
      }
      config = parsed as Record<string, unknown>;
    }
    const current = config.mcpServers;
    if (current !== undefined && (typeof current !== 'object' || current === null || Array.isArray(current))) {
      throw new Error(`"mcpServers" in ${file} is not an object. Nothing was changed.`);
    }
    const servers = { ...(current as Record<string, unknown> | undefined) };
    const there = Object.hasOwn(servers, MCP_SERVER_NAME);
    if (there && !isOurEntry(servers[MCP_SERVER_NAME])) {
      throw new Error(
        `A different MCP server named "${MCP_SERVER_NAME}" is registered in ${file}. ` +
        'comms leaves it alone. Remove or rename it yourself, then run this again.',
      );
    }
    if (entry === undefined) {
      if (!there) return false;
      delete servers[MCP_SERVER_NAME];
    } else {
      servers[MCP_SERVER_NAME] = entry;
    }
    config.mcpServers = servers;

    mkdirSync(dirname(file), { recursive: true });
    const mode = snapshot?.mode ?? 0o600;
    const temp = `${file}.comms-${randomUUID()}.tmp`;
    try {
      writeFileSync(temp, `${JSON.stringify(config, null, 2)}\n`, { flag: 'wx', mode });
      serversFileTesting.beforeSwap?.(file, attempt);
      // Swap only over the exact text checked above; otherwise start over from what is there now.
      if ((readServersSnapshot(file)?.text ?? null) !== before) continue;
      renameSync(temp, file);
      return true;
    } finally {
      rmSync(temp, { force: true });
    }
  }
  throw new Error(`${file} kept changing while comms was editing it. Close Claude Code and run this again; nothing was changed.`);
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
  // A fresh name nobody else can have created, readable by its owner only, then an atomic swap.
  const temp = `${path}.comms-${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(settings, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

const isOurHook = (hook: { command?: string }): boolean => typeof hook?.command === 'string' && (hook.command.includes(HOOK_MARKER) || (standalone && HOOK_EVENTS.some(event => hook.command === quote(process.execPath) + ' hook claude ' + event)));

/**
 * Removes comms' hook commands, leaving everything else as it was. A group
 * that also holds someone else's hooks keeps them. Returns how many were removed.
 */
function stripHooks(settings: Settings): number {
  let removed = 0;
  if (!settings.hooks || typeof settings.hooks !== 'object') return 0;
  for (const [event, groups] of Object.entries(settings.hooks)) {
    if (!Array.isArray(groups)) continue;
    const kept: HookGroup[] = [];
    for (const group of groups) {
      const hooks = Array.isArray(group?.hooks) ? group.hooks : [];
      const others = hooks.filter((h) => !isOurHook(h));
      removed += hooks.length - others.length;
      if (others.length === hooks.length) kept.push(group);
      else if (others.length > 0) kept.push({ ...group, hooks: others });
    }
    if (kept.length > 0) settings.hooks[event] = kept;
    else delete settings.hooks[event];
  }
  if (Object.keys(settings.hooks).length === 0) delete settings.hooks;
  return removed;
}

const quote = (text: string) => `"${text.replace(/(["\\$`])/g, '\\$1')}"`;

export async function installClaude(options: ClaudeInstallOptions = {}): Promise<string[]> {
  if (standalone) checkInstallPath();
  const p = paths(options);
  if (!existsSync(p.cli) || !existsSync(p.hook)) {
    throw new Error(`comms is not built: ${p.cli} is missing. Run \`npm run build\` in the comms directory first.`);
  }
  const wantsHooks = options.hooks !== false;
  const settings = wantsHooks || options.allowTools || existsSync(p.settings) ? readSettings(p.settings) : null;
  const lines: string[] = [];

  const existing = registration(p.servers);
  if (existing === 'ours' && options.preserveExisting) {
    return [`comms is already set up for Claude Code at ${p.scope} scope (${p.servers}). Left it unchanged.`];
  }
  if (existing === 'other') {
    throw new Error(
      `A different MCP server named "${MCP_SERVER_NAME}" is registered in ${p.servers}. ` +
      'comms leaves it alone. Remove or rename it yourself, then run this again.',
    );
  }
  const claude = claudeRunner(options);
  if (claude) {
    // Replace an earlier registration, so the command always points at this copy of comms.
    await claude.run(['mcp', 'remove', '--scope', p.scope, MCP_SERVER_NAME], p.cwd);
    const added = await claude.run(
      [
        'mcp', 'add', '--scope', p.scope,
        ...(options.channel ? ['--env', 'COMMS_CLAUDE_CHANNEL=on'] : []),
        MCP_SERVER_NAME, '--', p.node, ...serverEntry(p, options.channel === true).args,
      ],
      p.cwd,
    );
    if (added.code !== 0) {
      throw new Error(`could not register the MCP server with Claude Code: ${added.output || `claude exited with ${added.code}`}`);
    }
  } else {
    editServersFile(p.servers, serverEntry(p, options.channel === true));
  }
  lines.push(
    p.scope === 'user'
      ? `Registered the ${MCP_SERVER_NAME} MCP server with Claude Code for every project: the terminal and the desktop app's Code tab.`
      : `Registered the ${MCP_SERVER_NAME} MCP server in ${join(p.cwd, '.mcp.json')}.`,
  );
  if (claude?.desktop) lines.push('No `claude` command is on PATH, so comms used the Claude Code inside the Claude desktop app.');
  if (!claude) lines.push(`No Claude Code command was found, so comms wrote its entry into ${p.servers} itself, leaving the rest as it was.`);

  if (settings) {
    const removed = stripHooks(settings);
    if (wantsHooks) {
      settings.hooks ??= {};
      for (const event of HOOK_EVENTS) {
        (settings.hooks[event] ??= []).push({
          hooks: [{ type: 'command', command: standalone ? quote(p.node) + ' hook claude ' + event : `${quote(p.node)} ${quote(p.hook)} ${event}`, timeout: 5 }],
        });
      }
      lines.push(`Added hooks (${HOOK_EVENTS.join(', ')}) to ${p.settings}.`);
    }
    if (options.allowTools) {
      settings.permissions ??= {};
      const allow = Array.isArray(settings.permissions.allow) ? settings.permissions.allow : [];
      const already = allow.includes(ALLOW_RULE);
      if (!already) allow.push(ALLOW_RULE);
      settings.permissions.allow = allow;
      lines.push(already
        ? `The comms tools were already allowed without asking (rule "${ALLOW_RULE}" in ${p.settings}).`
        : `Allowed the comms tools without asking (rule "${ALLOW_RULE}" in ${p.settings}).`);
    }
    if (wantsHooks || removed || options.allowTools) writeSettings(p.settings, settings);
  }
  const allowedBefore = Array.isArray(settings?.permissions?.allow) && settings!.permissions!.allow!.includes(ALLOW_RULE);
  if (!options.allowTools && allowedBefore) {
    lines.push(
      `The comms tools stay allowed without asking (rule "${ALLOW_RULE}" in ${p.settings}, from an earlier install).`,
      'Run comms uninstall claude, then install again without --allow-tools, to have Claude Code ask first.',
    );
  } else if (!options.allowTools) {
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
      wantsHooks
        ? 'Inbox reminders appear at a prompt or tool call. An idle session is not woken.'
        : 'Installed without hooks. Use read_inbox to check for messages.',
      'To wake idle sessions too, see `--channel` in the README.',
    );
  }
  if (!wantsHooks) lines.push('Reconnect comms after changing conversations with /clear or /resume.');
  return lines;
}

export async function uninstallClaude(options: ClaudeInstallOptions = {}): Promise<string[]> {
  const p = paths(options);
  const lines: string[] = [];

  const existing = registration(p.servers);
  if (existing === 'other') {
    lines.push(`Left the MCP server named "${MCP_SERVER_NAME}" in ${p.servers} alone: it is not one comms installed.`);
  } else {
    const claude = claudeRunner(options);
    const removed = claude
      ? (await claude.run(['mcp', 'remove', '--scope', p.scope, MCP_SERVER_NAME], p.cwd)).code === 0
      : existing === 'ours' && editServersFile(p.servers, undefined);
    lines.push(
      removed
        ? `Removed the ${MCP_SERVER_NAME} MCP server from Claude Code.`
        : `No ${MCP_SERVER_NAME} MCP server was registered at ${p.scope} scope.`,
    );
  }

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
