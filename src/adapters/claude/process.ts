/**
 * Finding the Claude Code process a piece of comms code runs under. The MCP
 * server and the hooks are separate child processes of the same `claude`
 * process; its pid is how they find each other's files.
 */
import { execFileSync } from 'node:child_process';
import { basename } from 'node:path';

type Env = Record<string, string | undefined>;

function ps(args: string[]): string | null {
  try {
    return execFileSync('ps', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 });
  } catch {
    return null;
  }
}

/**
 * The pid of the `claude` process above this one: $CLAUDE_PID when Claude Code
 * sets it, else the nearest ancestor named "claude", else the direct parent.
 */
export function claudePid(env: Env = process.env, self: number = process.pid, parent: number = process.ppid): number {
  const fromEnv = Number(env.CLAUDE_PID);
  if (Number.isInteger(fromEnv) && fromEnv > 1) return fromEnv;

  const table = ps(['-axo', 'pid=,ppid=,comm=']);
  if (table) {
    const parents = new Map<number, { ppid: number; comm: string }>();
    for (const line of table.split('\n')) {
      const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
      if (match) parents.set(Number(match[1]), { ppid: Number(match[2]), comm: match[3]!.trim() });
    }
    let pid = parents.get(self)?.ppid ?? parent;
    for (let depth = 0; depth < 8 && pid > 1; depth++) {
      const entry = parents.get(pid);
      if (!entry) break;
      if (basename(entry.comm).replace(/^-/, '') === 'claude') return pid;
      pid = entry.ppid;
    }
  }
  return parent;
}

/** The full command line of a process, or null when it cannot be read. */
export function commandLine(pid: number): string | null {
  const out = ps(['-o', 'args=', '-p', String(pid)]);
  return out?.trim() || null;
}

/** An opaque stamp to distinguish a reused PID after an unclean exit. */
export function processStart(pid: number): string | undefined {
  return ps(['-o', 'lstart=', '-p', String(pid)])?.trim() || undefined;
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to someone else.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Whether to push messages into this Claude Code session as channel events.
 *
 * Claude Code gives a server no way to learn whether its channel is live, and
 * drops events without an error when it is not: when the session was started
 * without the channel flag, or when the organization's policy blocks
 * channels (the flag is then present and still does nothing). A pushed
 * message is marked read, so pushing into a dead channel would lose it.
 *
 * So pushing takes two things: the person turned it on (COMMS_CLAUDE_CHANNEL=on,
 * which `comms install claude --channel` sets), and this session was started
 * with comms in its channel flags.
 */
export function channelLoaded(
  serverName: string,
  pid: number,
  env: Env = process.env,
  args: string | null = commandLine(pid),
): boolean {
  const wanted = ['1', 'on', 'true', 'yes'].includes((env.COMMS_CLAUDE_CHANNEL ?? '').toLowerCase());
  return wanted && channelInCommandLine(serverName, args ?? '');
}

export function channelInCommandLine(serverName: string, args: string): boolean {
  if (!/--(?:dangerously-load-development-)?channels\b/.test(args)) return false;
  const escaped = serverName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[\\s=,])(?:server:${escaped}|plugin:${escaped}(?:@\\S+)?)(?=$|[\\s,])`).test(args);
}
