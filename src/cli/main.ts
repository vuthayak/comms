#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { HubClient, HubRequestError } from '../client.ts';
import { loginFingerprint, requireConfig } from '../config.ts';
import { AgentSchema, LabelSchema, RegisterSessionRequestSchema } from '../protocol.ts';
import { standalone } from '../runtime.ts';
import { VERSION } from '../version.ts';
import { clientCommand, parse, printable, UsageError } from './client.ts';
import type { CliIo } from './client.ts';

const USAGE = `comms — messaging for coding sessions

  comms --version
  comms init [--agents claude,codex,antigravity,cursor,claude-desktop|none] [--share-work]
  comms local start [--share-work] | status | stop

Workspaces (one per hub; the active one is what new agent sessions use):
  comms create <name> [--user <handle>] [--display <full name>] [--port <n>]
               [--network] [--share-work]     Host a new hub here and own it
  comms invite [--name <handle>] [--expires 7d] | list | revoke <id>
  comms join <invite link> | --stdin [--name <handle>] [--workspace <name>]
  comms workspaces                            List them; * marks the active one
  comms switch <workspace>
  comms hub start [--workspace <name>] [--network] [--share-work on|off]
  comms hub stop | status [--workspace <name>]
  comms hub share-work on|off [--workspace <name>]   Owners only
  comms device [--share-work on|off] [--auto-answer on|off]   This device's opt-outs
  comms doctor                                Check the setup and say what to fix
  comms open [--routing] [--no-open] [--json] Open the browser UI, starting the service as needed
  comms service start|stop|status [--json]    Manage the local background service
  comms service login on|off [--json]         Launch at login for this user
  comms desktop [--port <n>] [--no-open]      Run a foreground manager

  Hubs listen on this machine only unless started with --network, which lasts
  until the hub stops. Over plain HTTP, use a private network or VPN.

  comms login [--url <hub>] (--token-stdin | --token <token>) [--workspace <name>]
  comms whoami
  comms policy [--session <user/label or id>] [--receive-from <list>] [--requests-from <list>]
               [--auto-answer on|off] [--auto-answer-from <list>] [--auto-answer-routed on|off]
               Lists accept handles separated by commas, '*' or '[]' for nobody.
               To answer your own sessions, list your handle explicitly.
  comms policy --session <user/label or id> --reset    Use account defaults again
  comms ls [--user <handle>] [--all]
  comms find [words] [--file <path>] [--repo <repo>]   Who is working on something
  comms tell <person> <body> [--kind note|question|decision|request] [--request-id <key>]
                                            Name or @handle, one session or a private queue
  comms tells [<tell-id> | --limit <n>]     See delivery status and a question or decision reply
  comms decide [<message-id>]               Personally answer or decline in your terminal
  For tell and send, --kind decision accepts --expires 30m, 24h or 7d (1m–30d, default 7d).
  comms pending [assign <tell-id> <session> | dismiss <tell-id>]
  comms routing [--default <session> | --clear]
  comms review [<task-id>]                  Review a proposal or a draft in your terminal
  comms task <person|user/session> <objective> [--kind review|tests|patch]
             [--title <title>] [--files <suggestions>] [--request-id <key>] [--stdin]
  comms tasks [<task-id> | --limit <n>]      See proposals and released results
  comms tasks cancel <task-id>               Withdraw a proposal
  Requests to a teammate create a patch proposal. Use task to choose the kind.
  Requests between your own sessions stay in their inboxes.
  comms send <to> <body> [--kind note|question|decision|request] [--idempotency-key <key>]
  comms send --reply-to <message-id> <body>
  comms reply <message-id> <body>
  comms inbox [--wait [seconds]] [--peek] [--all] [--after <seq>] [--limit <n>]
  comms thread <message-id>
  comms log [--limit <n>]                    Recent messages across your sessions

  comms hub serve | user …                   Run comms hub --help for details
  comms install claude [--scope user|project] [--no-hooks] [--channel] [--allow-tools]
  comms install codex [--scope user|project] [--no-hooks] [--allow-tools]
  comms install antigravity [--scope user|project]
  comms install cursor [--scope user|project]
  comms install claude-desktop              Claude Desktop Chat only (Code uses install claude)
  comms uninstall claude|codex|antigravity|cursor|claude-desktop [--scope user|project]
  comms codex [Codex arguments]               Start Codex with live peer delivery
  comms codex --attach <thread-id> [--socket <path>]
  comms mcp --agent <name> [--label <label>] [--key <key>]
  comms mcp --agent codex [--thread <id> [--socket <path>]]
  comms hook claude|codex|antigravity <event> Read hook JSON on stdin

Addresses are user/label, a session ID, @user (online sessions), or '*' (all online peers).
Use --stdin instead of a message body. CLI sends and inbox use a stable human session
on this machine. Inbox marks returned messages read unless --peek is set.
Client commands accept --json. COMMS_URL and COMMS_TOKEN override the saved login.
--allow-tools preapproves all comms tools, including sending messages.
--channel opts into Claude Code channel delivery where the organization allows it.`;

const stdio: CliIo = {
  out: (line) => console.log(line), err: (line) => console.error(line),
  interactive: process.stdin.isTTY === true,
  async stdin(mode) {
    if (mode === 'agents') {
      const reader = createInterface({ input: process.stdin, output: process.stderr, historySize: 0 });
      try {
        for await (const line of reader) return line;
        throw new UsageError('Setup canceled.');
      } finally {
        reader.close();
      }
    }
    if (process.stdin.isTTY && !mode) return '';
    if (process.stdin.isTTY && mode === 'token') {
      // Let readline handle editing and restore the terminal on Ctrl-C/EOF.
      // Its output includes the characters typed, so discard that stream.
      const muted = new Writable({ write(_chunk, _encoding, done) { done(); } });
      const reader = createInterface({ input: process.stdin, output: muted, terminal: true, historySize: 0 });
      process.stderr.write('Comms token (hidden) ');
      try {
        for await (const line of reader) return line;
        return '';
      } finally {
        reader.close();
        muted.end();
        process.stderr.write('\n');
      }
    }
    if (process.stdin.isTTY) process.stderr.write('Enter the message, then press Ctrl-D on a new line.\n');
    process.stdin.setEncoding('utf8');
    let text = '';
    for await (const chunk of process.stdin) text += chunk;
    return text;
  },
};

function target(agent: string | undefined): 'codex' | 'claude' | 'antigravity' {
  if (agent === 'claude' || agent === 'claude-code') return 'claude';
  if (agent === 'codex') return agent;
  if (agent === 'antigravity') return agent;
  throw new UsageError('Select claude, codex or antigravity.');
}

async function mcp(args: string[], io: CliIo): Promise<void> {
  const { values, positionals } = parse(args, {
    agent: { type: 'string' }, label: { type: 'string' }, key: { type: 'string' },
    thread: { type: 'string' }, socket: { type: 'string' },
  });
  const agent = values.agent;
  if (positionals.length || !agent) throw new UsageError('Usage: comms mcp --agent <name>');
  const parsed = AgentSchema.safeParse(agent);
  if (!parsed.success) throw new UsageError('Invalid agent name. Use ' + parsed.error.issues[0]?.message + '.');
  if (values.label !== undefined && !LabelSchema.safeParse(values.label).success) throw new UsageError('Invalid session label.');
  if (values.key !== undefined && (!values.key.trim() || !RegisterSessionRequestSchema.shape.key.safeParse(values.key).success)) {
    throw new UsageError('Session key must be 1–200 characters without control characters.');
  }
  if (agent !== 'codex' && (values.thread || values.socket)) throw new UsageError('--thread and --socket are for Codex only.');
  if (values.key && ['codex', 'claude', 'claude-code', 'claude-desktop', 'cursor', 'antigravity'].includes(agent)) throw new UsageError('--key is for generic agents. Codex, Claude, Antigravity and Cursor determine their own keys.');
  if (values.socket && !values.thread) throw new UsageError('Use --socket with --thread <id>.');
  const config = requireConfig();
  const client = new HubClient(config);
  const decisionLogin = process.platform === 'darwin' && !process.env.COMMS_FORK && !process.env.COMMS_URL && !process.env.COMMS_TOKEN
    ? loginFingerprint(config) : undefined;
  const { runMcp, pullAdapter } = await import('../mcp/index.ts');
  if (agent === 'cursor') {
    const { cursorAdapter } = await import('../adapters/cursor/index.ts');
    return runMcp({ decisionLogin, adapter: cursorAdapter(config), client, label: values.label, log: io.err });
  }
  if (agent === 'claude-desktop') {
    const { claudeDesktopAdapter } = await import('../adapters/claude-desktop.ts');
    return runMcp({ decisionLogin, adapter: claudeDesktopAdapter(config), client, label: values.label, log: io.err });
  }
  if (agent === 'antigravity') {
    const { antigravityAdapter } = await import('../adapters/antigravity/index.ts');
    return runMcp({ decisionLogin, adapter: antigravityAdapter(config), client, label: values.label, log: io.err });
  }
  const adapter = agent === 'codex'
    ? (await import('../adapters/codex/index.ts')).codexAdapter({ threadId: values.thread, socket: values.socket })
    : agent === 'claude' || agent === 'claude-code'
      ? (await import('../adapters/claude/index.ts')).claudeAdapter()
      : pullAdapter(agent, values.key);
  const externalWork = agent === 'codex' && !values.thread && process.env.COMMS_CODEX_BRIDGE === '1';
  await runMcp({ decisionLogin, adapter, client, label: values.label, log: io.err, externalWork });
}

export async function runCli(argv: string[], io: CliIo = stdio): Promise<number> {
  const [command, ...args] = argv;
  try {
    if (command === '--version' || command === '-v') {
      io.out(VERSION);
      return 0;
    }
    if (command === 'hub' && ['start', 'stop', 'status', 'share-work'].includes(args[0] ?? '')) {
      await (await import('./workspace.ts')).hostedCommand(args[0]!, args.slice(1), io);
      return 0;
    }
    if (command === 'hub') return await (await import('../hub/main.ts')).runHub(args, io);
    if ((!command && !standalone) || ['--help', '-h', 'help'].includes(command ?? '') || ['-h', '--help'].includes(args[0] ?? '')) {
      io.out(USAGE);
      return 0;
    }
    if (command === 'decide') {
      if (io !== stdio) throw new UsageError('Run comms decide in your own interactive terminal.');
      return await (await import('./decide.ts')).decide(args);
    }
    if (command === 'review') {
      if (io !== stdio) throw new UsageError('Run comms review in your own interactive terminal.');
      return await (await import('./review.ts')).review(args);
    }
    if (command === 'service' || command === 'open' || !command) {
      return await (await import('./service.ts')).service(command === 'service' ? args : ['open', ...args], io, runCli);
    }
    if (command === 'mcp') {
      await mcp(args, io);
      return 0;
    }
    if (command === 'init' || command === 'local') {
      await (await import('./init.ts')).setup(command, args, io);
      return 0;
    }
    if (['create', 'invite', 'join', 'workspaces', 'switch', 'device', 'doctor'].includes(command)) {
      return (await (await import('./workspace.ts')).workspaceCommand(command, args, io)) ? 0 : 1;
    }
    if (command === 'desktop') return await (await import('./desktop.ts')).desktop(args, io, runCli);
    if (command === 'codex') return await (await import('../adapters/codex/launch.ts')).runCodex(args, io.err);
    if (command === 'hook' && args.length === 1 && args[0] === 'cursor') {
      await import('../adapters/cursor/hook-main.ts');
      return 0;
    }
    if (command === 'hook') {
      const name = target(args[0]);
      const event = args[1];
      if (!event || args.length !== 2) throw new UsageError('Usage: comms hook <agent> <event>');
      const stdin = await io.stdin();
      const result = name === 'codex'
        ? await (await import('../adapters/codex/hooks.ts')).runCodexHook(event, stdin)
        : name === 'antigravity'
          ? await (await import('../adapters/antigravity/hooks.ts')).runAntigravityHook(event, stdin)
          : await (await import('../adapters/claude/hooks.ts')).runClaudeHook(event, stdin);
      if (result.stdout) io.out(result.stdout);
      return result.exitCode;
    }
    if (command === 'install' || command === 'uninstall') {
      const { values, positionals } = parse(args, {
        scope: { type: 'string' }, 'no-hooks': { type: 'boolean' },
        channel: { type: 'boolean' }, 'allow-tools': { type: 'boolean' },
      });
      const [agent] = positionals;
      const name = agent === 'cursor' || agent === 'claude-desktop' ? agent : target(agent);
      const scope = values.scope ?? 'user';
      if (positionals.length !== 1 || (scope !== 'user' && scope !== 'project')) throw new UsageError('Use --scope user or --scope project.');
      const install = command === 'install';
      if (!install && (values['no-hooks'] || values.channel || values['allow-tools'])) {
        throw new UsageError('--no-hooks, --channel and --allow-tools apply to install only.');
      }
      let lines: string[];
      if (name === 'cursor' || name === 'claude-desktop') {
        if (values['no-hooks'] || values.channel || values['allow-tools']) throw new UsageError('Only --scope applies to ' + name + '.');
        if (name === 'claude-desktop' && scope !== 'user') throw new UsageError('Claude Desktop Chat only supports --scope user.');
        lines = (await import('./stdio.ts')).configureStdio(name, install, scope);
      } else if (name === 'antigravity') {
        if (values['no-hooks'] || values.channel || values['allow-tools']) throw new UsageError('Only --scope applies to antigravity.');
        const { installAntigravity, uninstallAntigravity } = await import('../adapters/antigravity/install.ts');
        lines = await (install ? installAntigravity : uninstallAntigravity)({ scope });
      } else if (name === 'codex') {
        if (values.channel) throw new UsageError('--channel is for Claude only. Use comms codex for live delivery.');
        const { installCodex, uninstallCodex } = await import('../adapters/codex/install.ts');
        lines = await (install ? installCodex : uninstallCodex)({
          scope, hooks: !values['no-hooks'], allowTools: values['allow-tools'],
        });
      } else {
        const { installClaude, uninstallClaude } = await import('../adapters/claude/install.ts');
        lines = await (install ? installClaude : uninstallClaude)({
          scope, hooks: !values['no-hooks'],
          ...(values.channel && { channel: true }),
          ...(values['allow-tools'] && { allowTools: true }),
        });
      }
      for (const line of lines) io.out(line);
      return 0;
    }
    await clientCommand(command, args, io);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const prefix = error instanceof HubRequestError ? error.code + ': ' : '';
    if (args.slice(0, args.includes('--') ? args.indexOf('--') : undefined).includes('--json')) {
      const code = error instanceof HubRequestError ? error.code : error instanceof UsageError ? 'usage' : 'failed';
      io.out(JSON.stringify({ error: { code, message } }));
    }
    io.err('comms: ' + printable(prefix + message));
    return error instanceof UsageError ? 2 : 1;
  }
}

if (process.send && process.argv[2] === 'decision-dialog') {
  process.exitCode = await (await import('./decision-dialog.ts')).decisionDialog();
} else if (standalone && process.send && process.argv[2] === 'hosted-worker') {
  (await import('./local.ts')).hostedWorker();
} else if (standalone || (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  process.exitCode = await runCli(process.argv.slice(2));
}
