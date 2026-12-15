import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { checkInstallPath, installedArgs, standalone } from '../../runtime.ts';
import { MCP_SERVER_NAME } from '../../adapter.ts';
import { LIMITS } from '../../protocol.ts';
import { codexExecutable } from '../executables.ts';
import { CODEX_HOOKS } from './hooks.ts';

export interface CodexInstallOptions {
  scope?: 'user' | 'project';
  cwd?: string;
  hooks?: boolean;
  /** Explicit opt-in for all comms MCP tools, including outbound messages. */
  allowTools?: boolean;
  codexHome?: string;
  packageRoot?: string;
  /** Init leaves existing hook and approval choices intact. */
  preserveExisting?: boolean;
}

const digest = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 24);
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

export function builtCli(packageRoot?: string): string {
  if (standalone) return process.execPath;
  const root = packageRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
  const cli = join(root, 'dist', 'cli', 'main.js');
  if (!existsSync(cli)) throw new Error('Run npm run build in the comms directory first. Missing ' + cli);
  return cli;
}

/** Use the same registration when launching a private app-server or installing permanently. */
export function codexMcpConfig(cli: string) {
  return {
    command: process.execPath,
    args: installedArgs(cli, ['mcp', '--agent', 'codex']),
    env_vars: ['COMMS_CONFIG', 'COMMS_HOME', 'COMMS_URL', 'COMMS_TOKEN', 'COMMS_AUTO_ANSWER', 'COMMS_SHARE_WORK'],
    // The maximum long poll alone consumes Codex's default 60 seconds.
    tool_timeout_sec: LIMITS.waitSeconds + 20,
  };
}

// Codex groups tables by parent when it rewrites settings. Give each table
// its own markers, with the closing marker attached to its last value, so a
// later `codex mcp add` can insert other servers between ours and the hooks.
function managed(lines: string[]): string {
  const content = lines.join('\n');
  return '\n# >>> comms managed ' + digest(content + '\n') + '\n' + content + ' # <<< comms managed\n';
}

function block(cli: string, hooks: boolean, allowTools: boolean, background: boolean): string {
  const lines = ['[mcp_servers.' + MCP_SERVER_NAME + ']'];
  for (const [name, value] of Object.entries(codexMcpConfig(cli))) lines.push(name + ' = ' + JSON.stringify(value));
  if (allowTools) lines.push('default_tools_approval_mode = "approve"');
  let result = managed(lines);
  if (hooks) {
    for (const event of CODEX_HOOKS) {
      const command = [quote(process.execPath), ...installedArgs(cli, []).map(quote), 'hook codex', event].join(' ');
      // SessionEnd is always synchronous. It only has to close presence.
      const asyncHook = background && event !== 'SessionEnd';
      result += managed(['[[hooks.' + event + ']]', '[[hooks.' + event + '.hooks]]',
        'type = "command"', 'command = ' + JSON.stringify(command),
        ...(asyncHook ? ['async = true', 'timeout = 3'] : ['timeout = 1'])]);
    }
  }
  return result;
}

function removeBlock(text: string): string {
  const edited = new Error('The managed comms block was edited. Review it in config.toml before changing this installation.');
  const pattern = /(?:^|\n)# >>> comms managed ([a-f0-9]{24})\n([\s\S]*?)[ \n]# <<< comms managed\n/g;
  const base = text.replace(pattern, (match: string, hash: string, content: string, offset: number) => {
    if (hash !== digest(content + '\n')) throw edited;
    // Do not strand user-added keys under the preceding TOML table.
    const rest = text.slice(offset + match.length).replace(/^(?:[ \t]*#.*\n|[ \t]*\n)*/, '').trimStart();
    if (rest && !rest.startsWith('[')) throw edited;
    return '';
  });
  if (/# (?:>>>|<<<) comms managed/.test(base)) throw edited;
  return base;
}

/** Validate with Codex itself in a disposable home before changing any live configuration. */
async function validate(binary: string, text: string, cli: string): Promise<void> {
  const temp = mkdtempSync(join(tmpdir(), 'comms-validate-'));
  try {
    writeFileSync(join(temp, 'config.toml'), text, { mode: 0o600 });
    const { stdout } = await promisify(execFile)(binary, ['mcp', 'get', MCP_SERVER_NAME, '--json'], {
      cwd: temp, timeout: 10_000, env: { PATH: process.env.PATH, HOME: temp, CODEX_HOME: temp },
    });
    const server = JSON.parse(stdout);
    if (server.transport?.command !== process.execPath || server.transport?.args?.[0] !== codexMcpConfig(cli).args[0]) {
      throw new Error('Wrong MCP command');
    }
  } catch {
    throw new Error('Codex could not load the proposed configuration. Check for a conflicting comms server or inline hooks. Existing settings are unchanged.');
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

async function edit(options: CodexInstallOptions, install: boolean): Promise<string[]> {
  if (standalone && install) checkInstallPath();
  const folder = options.scope === 'project' ? resolve(options.cwd ?? process.cwd(), '.codex')
    : options.codexHome || process.env.CODEX_HOME || join(homedir(), '.codex');
  const path = join(folder, 'config.toml');
  if (existsSync(path) && !lstatSync(path).isFile()) throw new Error('Refusing to replace a non-regular file at ' + path);
  const read = () => existsSync(path) ? readFileSync(path, 'utf8') : '';
  const original = read();
  const base = removeBlock(original);
  if (install && options.preserveExisting && base !== original && original.includes('[mcp_servers.comms]')) {
    return ['Codex already has comms in ' + path + '. Left it unchanged.'];
  }
  const hooks = options.hooks !== false;
  const cli = install ? builtCli(options.packageRoot) : undefined;
  let next = base;
  let background = hooks;
  if (cli) {
    const binary = codexExecutable();
    next += block(cli, hooks, options.allowTools === true, background);
    try {
      await validate(binary, next, cli);
    } catch (error) {
      // Older clients can reject the async field. Validate the fallback
      // in isolation too, before making any change to the real config.
      if (!hooks) throw error;
      background = false;
      next = base + block(cli, hooks, options.allowTools === true, background);
      await validate(binary, next, cli);
    }
  }
  if (next === original && !install) return ['No managed comms installation in ' + path + '.'];
  if (next !== original) {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const temp = path + '.' + randomUUID() + '.tmp';
    try {
      writeFileSync(temp, next, { flag: 'wx', mode: 0o600 });
      if (read() !== original) throw new Error('Codex settings changed during installation. Please retry.');
      renameSync(temp, path);
    } finally {
      rmSync(temp, { force: true });
    }
  }
  if (!install) return ['Removed the managed comms configuration from ' + path + '. Restart Codex.'];
  return [
    'Registered the comms MCP server in ' + path + '.',
    options.allowTools
      ? 'Preapproved all comms tools, including sending messages. Reinstall without --allow-tools to restore the default.'
      : 'Codex retains its own tool approval policy. Sending a message may require your approval.',
    ...(options.scope === 'project' ? [] : ['This connects local Codex chats in the desktop app and terminal. Restart the app and start a new chat.']),
    hooks ? 'Review the comms hooks in Codex for session discovery and inbox reminders.' : 'Installed without hooks. Use read_inbox to check for messages.',
    ...(hooks && !background ? ['This Codex rejected background hooks. Inbox checks use a short timeout.'] : []),
    'Run comms codex for live delivery of direct questions, requests and replies, including while idle.',
  ];
}

export const installCodex = (options: CodexInstallOptions = {}) => edit(options, true);
export const uninstallCodex = (options: CodexInstallOptions = {}) => edit(options, false);
